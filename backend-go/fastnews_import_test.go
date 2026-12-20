package fastread

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"testing"

	fastcas "github.com/FastR-D/FastCAS/sdk/go"
)

type fastNewsServiceFixture struct {
	link   *fastcas.Link
	active bool
	deny   bool
}

func (f *fastNewsServiceFixture) VerifyAccessToken(_ context.Context, raw, audience string, scopes ...string) (*fastcas.AccessClaims, error) {
	if f.deny || raw != "news-service" || audience != "fastread" || len(scopes) != 1 || scopes[0] != fastNewsImportScope {
		return nil, errors.New("bad token")
	}
	return &fastcas.AccessClaims{Subject: fastNewsServiceClient, ClientID: fastNewsServiceClient, Service: true}, nil
}
func (f *fastNewsServiceFixture) IntrospectToken(context.Context, string) (*fastcas.Introspection, error) {
	return &fastcas.Introspection{Active: f.active, Subject: fastNewsServiceClient, ClientID: fastNewsServiceClient, Audience: []string{"fastread"}, Scope: fastNewsImportScope}, nil
}
func (f *fastNewsServiceFixture) ResolveLink(context.Context, string) (*fastcas.Link, error) {
	return f.link, nil
}

func fastNewsServer(t *testing.T) (*Store, *App, *fastNewsServiceFixture, Principal) {
	t.Helper()
	s := testStore(t)
	user, _ := testUser(t, s, "import@example.test", false)
	if _, e := s.DB.Exec(`INSERT INTO fastcas_links VALUES(?,?,?,?,?,?,?,?)`, "https://cas.test", "link-1", "fastread", user.UserID, "subject-1", "active", 1, "{}"); e != nil {
		t.Fatal(e)
	}
	fixture := &fastNewsServiceFixture{active: true, link: &fastcas.Link{ID: "link-1", ClientID: "fastread", LocalRef: user.UserID, Subject: "subject-1", State: "active", Version: 1}}
	a := NewApp(s)
	a.workspaceIssuer = "https://cas.test"
	a.workspaceClient = "fastread"
	a.workspaceCAS = fixture
	a.RegisterFastNewsImport()
	return s, a, fixture, user
}

func fastNewsCall(a *App, path, key string, body any) *httptest.ResponseRecorder {
	var buffer bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buffer).Encode(body)
	}
	r := httptest.NewRequest("POST", path, &buffer)
	r.Header.Set("Authorization", "Bearer news-service")
	if key != "" {
		r.Header.Set("Idempotency-Key", key)
	}
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	return w
}

func fastNewsPapers() []any {
	return []any{
		Row{"external_id": "paper-a", "title": "Prompt Injection in Agent Tools", "authors": []any{"Alice Researcher"}, "abstract": "摘要", "url": "https://arxiv.org/abs/2401.00001", "venue": "USENIX Security", "year": "2026"},
		Row{"external_id": "paper-b", "title": "Second Paper", "authors": []any{}, "url": ""},
	}
}

func TestFastNewsImportRequiresServiceToken(t *testing.T) {
	_, a, fixture, _ := fastNewsServer(t)
	if w := call(a, "POST", "/api/integrations/fastnews/import", "", "", Row{}); w.Code != 401 {
		t.Fatalf("missing bearer got %d: %s", w.Code, w.Body.String())
	}
	fixture.active = false
	if w := fastNewsCall(a, "/api/integrations/fastnews/import", "key-1", Row{"subject": "subject-1", "papers": fastNewsPapers()}); w.Code != 403 {
		t.Fatalf("inactive token got %d: %s", w.Code, w.Body.String())
	}
	fixture.active = true
	fixture.deny = true
	if w := fastNewsCall(a, "/api/integrations/fastnews/import", "key-1", Row{"subject": "subject-1", "papers": fastNewsPapers()}); w.Code != 401 {
		t.Fatalf("bad service got %d: %s", w.Code, w.Body.String())
	}
}

func TestFastNewsImportRejectsUnlinkedSubject(t *testing.T) {
	_, a, _, _ := fastNewsServer(t)
	body := Row{"subject": "unknown-subject", "papers": fastNewsPapers()}
	if w := fastNewsCall(a, "/api/integrations/fastnews/import", "key-1", body); w.Code != 409 {
		t.Fatalf("unlinked subject got %d: %s", w.Code, w.Body.String())
	}
}

func TestFastNewsImportStoresPapersAndBatchJob(t *testing.T) {
	s, a, _, user := fastNewsServer(t)
	if _, e := s.DB.Exec(`INSERT INTO knowledge_bases VALUES('kb-1',?,'论文合集','',?)`, user.WorkspaceID, Now()); e != nil {
		t.Fatal(e)
	}
	body := Row{"subject": "subject-1", "knowledge_base_id": "kb-1", "organize": false, "papers": fastNewsPapers()}
	w := fastNewsCall(a, "/api/integrations/fastnews/import", "key-1", body)
	if w.Code != 200 {
		t.Fatalf("import got %d: %s", w.Code, w.Body.String())
	}
	result := decodeResponse(t, w)
	if Str(result["knowledge_base_id"]) != "kb-1" || Str(result["batch_job_id"]) == "" {
		t.Fatalf("unexpected receipt: %v", result)
	}
	rows := snapshotRows(result["results"])
	if len(rows) != 2 || Str(rows[0]["pdf"]) != "queued" || Str(rows[1]["pdf"]) != "no_url" {
		t.Fatalf("unexpected results: %v", rows)
	}
	var origin string
	if e := s.DB.QueryRow(`SELECT origin FROM knowledge_papers WHERE knowledge_id='kb-1' AND paper_id=?`, Str(rows[0]["paper_id"])).Scan(&origin); e != nil || origin != "fastnews" {
		t.Fatalf("membership origin %q: %v", origin, e)
	}
	var members int
	if e := s.DB.QueryRow(`SELECT count(*) FROM knowledge_papers WHERE knowledge_id='kb-1'`).Scan(&members); e != nil || members != 2 {
		t.Fatalf("members %d: %v", members, e)
	}
	var kind string
	if e := s.DB.QueryRow(`SELECT kind FROM jobs WHERE workspace_id=? AND dedupe_key='fastnews-batch:key-1'`, user.WorkspaceID).Scan(&kind); e != nil || kind != "import_fastnews" {
		t.Fatalf("batch job %q: %v", kind, e)
	}
	// Replaying the same batch is idempotent: no duplicate papers, same batch job.
	again := fastNewsCall(a, "/api/integrations/fastnews/import", "key-1", body)
	if again.Code != 200 {
		t.Fatalf("replay got %d: %s", again.Code, again.Body.String())
	}
	replay := decodeResponse(t, again)
	if Str(replay["batch_job_id"]) != Str(result["batch_job_id"]) {
		t.Fatalf("replay changed batch job: %v vs %v", replay["batch_job_id"], result["batch_job_id"])
	}
	var papers int
	if e := s.DB.QueryRow(`SELECT count(*) FROM papers WHERE workspace_id=?`, user.WorkspaceID).Scan(&papers); e != nil || papers != 2 {
		t.Fatalf("papers %d: %v", papers, e)
	}
}

func TestFastNewsImportRejectsForeignKnowledgeBase(t *testing.T) {
	s, a, _, _ := fastNewsServer(t)
	other, _ := testUser(t, s, "other@example.test", false)
	if _, e := s.DB.Exec(`INSERT INTO knowledge_bases VALUES('kb-other',?,'他人的库','',?)`, other.WorkspaceID, Now()); e != nil {
		t.Fatal(e)
	}
	body := Row{"subject": "subject-1", "knowledge_base_id": "kb-other", "papers": fastNewsPapers()}
	if w := fastNewsCall(a, "/api/integrations/fastnews/import", "key-1", body); w.Code != 422 {
		t.Fatalf("foreign kb got %d: %s", w.Code, w.Body.String())
	}
}

func runFastNewsBatch(t *testing.T, s *Store, job Row) Row {
	t.Helper()
	if _, e := s.DB.Exec(`UPDATE jobs SET state='running',attempts=attempts+1,lease_owner='test-owner',lease_until=?,deadline=? WHERE id=?`, Now()+45, Now()+900, job["id"]); e != nil {
		t.Fatal(e)
	}
	job, e := s.One(`SELECT * FROM jobs WHERE id=?`, job["id"])
	if e != nil {
		t.Fatal(e)
	}
	if e = executeFastNewsImport(context.Background(), s, job, "test-owner", Object(job["payload"])); e != nil {
		t.Fatal(e)
	}
	state, e := s.One(`SELECT * FROM jobs WHERE id=?`, job["id"])
	if e != nil {
		t.Fatal(e)
	}
	return state
}

func TestFastNewsBatchOrchestratorFansOutAndSettles(t *testing.T) {
	s, a, _, user := fastNewsServer(t)
	if _, e := s.DB.Exec(`INSERT INTO knowledge_bases VALUES('kb-1',?,'论文合集','',?)`, user.WorkspaceID, Now()); e != nil {
		t.Fatal(e)
	}
	w := fastNewsCall(a, "/api/integrations/fastnews/import", "key-1", Row{"subject": "subject-1", "knowledge_base_id": "kb-1", "papers": fastNewsPapers()})
	if w.Code != 200 {
		t.Fatalf("import got %d: %s", w.Code, w.Body.String())
	}
	job, e := s.One(`SELECT * FROM jobs WHERE workspace_id=? AND dedupe_key='fastnews-batch:key-1'`, user.WorkspaceID)
	if e != nil {
		t.Fatal(e)
	}
	state := runFastNewsBatch(t, s, job)
	if Str(state["state"]) != "queued" {
		t.Fatalf("orchestrator should reschedule while children run, got %v (%v)", state["state"], state["error"])
	}
	children, e := s.All(`SELECT id,payload,state FROM jobs WHERE workspace_id=? AND kind='import_url'`, user.WorkspaceID)
	if e != nil || len(children) != 1 {
		t.Fatalf("children %d: %v", len(children), e)
	}
	childPayload := Object(children[0]["payload"])
	if Str(childPayload["origin"]) != "fastnews" || Str(childPayload["knowledge_id"]) != "kb-1" || Str(childPayload["paper_id"]) == "" {
		t.Fatalf("unexpected child payload: %v", childPayload)
	}
	if _, e = s.DB.Exec(`UPDATE jobs SET state='succeeded' WHERE id=?`, children[0]["id"]); e != nil {
		t.Fatal(e)
	}
	state = runFastNewsBatch(t, s, job)
	if Str(state["state"]) != "succeeded" {
		t.Fatalf("orchestrator should settle, got %v (%v)", state["state"], state["error"])
	}
	result := Object(state["result"])
	done := snapshotRows(result["done"])
	if len(done) != 2 {
		t.Fatalf("done %d: %v", len(done), done)
	}
}

func TestFastNewsBatchOrchestratorRespectsQueueCap(t *testing.T) {
	s, a, _, user := fastNewsServer(t)
	if _, e := s.DB.Exec(`INSERT INTO knowledge_bases VALUES('kb-1',?,'论文合集','',?)`, user.WorkspaceID, Now()); e != nil {
		t.Fatal(e)
	}
	w := fastNewsCall(a, "/api/integrations/fastnews/import", "key-1", Row{"subject": "subject-1", "knowledge_base_id": "kb-1", "papers": fastNewsPapers()})
	if w.Code != 200 {
		t.Fatalf("import got %d: %s", w.Code, w.Body.String())
	}
	job, e := s.One(`SELECT * FROM jobs WHERE workspace_id=? AND dedupe_key='fastnews-batch:key-1'`, user.WorkspaceID)
	if e != nil {
		t.Fatal(e)
	}
	for i := 0; i < 30; i++ {
		if _, e = s.DB.Exec(`INSERT INTO jobs(id,workspace_id,user_id,kind,dedupe_key,payload,state,available,created,updated) VALUES(?,?,?,'index',?,'{}','queued',?,?,?)`, "filler-"+Str(i), user.WorkspaceID, user.UserID, "filler:"+Str(i), Now(), Now(), Now()); e != nil {
			t.Fatal(e)
		}
	}
	state := runFastNewsBatch(t, s, job)
	if Str(state["state"]) != "queued" {
		t.Fatalf("orchestrator should stay queued under a full queue, got %v", state["state"])
	}
	var children int
	if e := s.DB.QueryRow(`SELECT count(*) FROM jobs WHERE workspace_id=? AND kind='import_url'`, user.WorkspaceID).Scan(&children); e != nil || children != 0 {
		t.Fatalf("children %d: %v", children, e)
	}
}
