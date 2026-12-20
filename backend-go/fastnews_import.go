package fastread

// FastNews → FastRead batch import.
//
// FastNews pushes a batch of paper metadata with a client_credentials service
// token (`fastnews-sync`, scope `fastnews:import`). The asserted subject must
// resolve to an active local FastCAS binding; papers land in that user's
// knowledge base immediately and PDF downloads run as ordinary `import_url`
// jobs orchestrated by the `import_fastnews` job kind.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	fastNewsServiceClient = "fastnews-sync"
	fastNewsImportScope   = "fastnews:import"
	fastNewsBatchLimit    = 100
	// jobQueueCap mirrors the EnqueueTx workspace limit, and importFanoutLimit
	// keeps headroom for the jobs a running import spawns (index/organize/
	// book_questions); filling to the hard cap would make those child enqueues
	// fail with 429 and abort the import transaction.
	jobQueueCap       = 30
	importFanoutLimit = 20
)

func (a *App) RegisterFastNewsImport() {
	a.Public("POST /api/integrations/fastnews/knowledge-bases", a.fastNewsKnowledgeBases)
	a.Public("POST /api/integrations/fastnews/import", a.fastNewsImport)
}

// requireFastNewsService mirrors the workspaceSummary receiver contract:
// offline verification first, then central introspection for live revocation.
func (a *App) requireFastNewsService(r *http.Request) error {
	if a.workspaceCAS == nil {
		return Error(503, "FastCAS 未配置")
	}
	authorization := r.Header.Get("Authorization")
	if !strings.HasPrefix(authorization, "Bearer ") {
		return Error(401, "需要 FastCAS 服务令牌")
	}
	raw := strings.TrimPrefix(authorization, "Bearer ")
	claims, e := a.workspaceCAS.VerifyAccessToken(r.Context(), raw, a.workspaceClient, fastNewsImportScope)
	if e != nil || claims == nil || !claims.Service || claims.Subject != fastNewsServiceClient || claims.ClientID != fastNewsServiceClient {
		return Error(401, "FastNews 服务令牌无效")
	}
	live, e := a.workspaceCAS.IntrospectToken(r.Context(), raw)
	if e != nil || live == nil || !live.Active || live.Subject != claims.Subject || live.ClientID != claims.ClientID || !slices.Contains(live.Audience, a.workspaceClient) || !slices.Contains(strings.Fields(live.Scope), fastNewsImportScope) {
		return Error(403, "FastNews 导入权限不足")
	}
	return nil
}

// fastNewsAccount resolves the asserted subject to the local user and their
// single owner workspace. It never merges by email and never provisions.
func (a *App) fastNewsAccount(ctx context.Context, subject string) (string, string, error) {
	if subject == "" || len(subject) > 256 {
		return "", "", Error(400, "需要有效的 CAS 身份")
	}
	local, e := a.Store.One(`SELECT * FROM fastcas_links WHERE issuer=? AND client_id=? AND subject=? ORDER BY version DESC LIMIT 1`, a.workspaceIssuer, a.workspaceClient, subject)
	if e == sql.ErrNoRows || (e == nil && Str(local["state"]) != "active") {
		return "", "", Error(409, "请先在 FastRead 认证同一 FastCAS 账号")
	}
	if e != nil {
		return "", "", e
	}
	remote, e := a.workspaceCAS.ResolveLink(ctx, subject)
	if e != nil {
		return "", "", Error(503, "暂时无法确认 FastCAS 账号绑定")
	}
	if remote == nil || remote.ID != Str(local["id"]) || remote.LocalRef != Str(local["user_id"]) || remote.Subject != subject || remote.ClientID != a.workspaceClient || remote.State != "active" || float64(remote.Version) != Num(local["version"]) {
		return "", "", Error(403, "FastCAS 账号绑定已更改，请重新认证")
	}
	user := Str(local["user_id"])
	account, e := a.Store.One(`SELECT disabled FROM users WHERE id=?`, user)
	if e == sql.ErrNoRows || (e == nil && Num(account["disabled"]) != 0) {
		return "", "", Error(403, "FastRead 账号已停用")
	}
	if e != nil {
		return "", "", e
	}
	rows, e := a.Store.All(`SELECT workspace_id FROM memberships WHERE user_id=? AND role='owner'`, user)
	if e != nil {
		return "", "", e
	}
	if len(rows) != 1 {
		return "", "", Error(409, "该用户没有唯一的个人工作区")
	}
	return user, Str(rows[0]["workspace_id"]), nil
}

func decodeFastNewsBody(w http.ResponseWriter, r *http.Request, target any) error {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	if e := decoder.Decode(target); e != nil {
		return Error(422, "请求内容无效")
	}
	if decoder.Decode(&struct{}{}) != io.EOF {
		return Error(422, "请求内容无效")
	}
	return nil
}

func (a *App) fastNewsKnowledgeBases(w http.ResponseWriter, r *http.Request) error {
	if e := a.requireFastNewsService(r); e != nil {
		return e
	}
	var body struct {
		Subject string `json:"subject"`
	}
	if e := decodeFastNewsBody(w, r, &body); e != nil {
		return e
	}
	_, workspace, e := a.fastNewsAccount(r.Context(), strings.TrimSpace(body.Subject))
	if e != nil {
		return e
	}
	rows, e := a.Store.All(`SELECT k.id,k.name,k.description,(SELECT count(*) FROM knowledge_papers kp JOIN papers p ON p.id=kp.paper_id WHERE kp.knowledge_id=k.id AND p.archived=0) paper_count FROM knowledge_bases k WHERE workspace_id=? ORDER BY name`, workspace)
	if e != nil {
		return e
	}
	items := []Row{}
	for _, row := range rows {
		items = append(items, Row{"id": row["id"], "name": row["name"], "description": row["description"], "paper_count": row["paper_count"]})
	}
	JSON(w, 200, Row{"items": items})
	return nil
}

type fastNewsPaper struct {
	ExternalID string   `json:"external_id"`
	Title      string   `json:"title"`
	Authors    []string `json:"authors"`
	Abstract   string   `json:"abstract"`
	URL        string   `json:"url"`
	Venue      string   `json:"venue"`
	Year       string   `json:"year"`
}

func normalizeFastNewsURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	if len(raw) > 2048 {
		return "", Error(422, "论文地址过长")
	}
	address, e := url.Parse(raw)
	if e != nil || address.Hostname() == "" || (address.Scheme != "http" && address.Scheme != "https") || address.User != nil {
		return "", Error(422, "论文地址无效")
	}
	return raw, nil
}

func (a *App) fastNewsImport(w http.ResponseWriter, r *http.Request) error {
	if e := a.requireFastNewsService(r); e != nil {
		return e
	}
	key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if key == "" || len(key) > 120 {
		return Error(400, "需要有效 Idempotency-Key")
	}
	var body struct {
		Subject         string          `json:"subject"`
		KnowledgeBaseID string          `json:"knowledge_base_id"`
		Organize        *bool           `json:"organize"`
		Papers          []fastNewsPaper `json:"papers"`
	}
	if e := decodeFastNewsBody(w, r, &body); e != nil {
		return e
	}
	if len(body.Papers) < 1 || len(body.Papers) > fastNewsBatchLimit {
		return Error(422, "请一次导入 1–100 篇论文")
	}
	seen := map[string]bool{}
	for i := range body.Papers {
		paper := &body.Papers[i]
		paper.ExternalID = strings.TrimSpace(paper.ExternalID)
		paper.Title = strings.TrimSpace(paper.Title)
		if paper.ExternalID == "" || utf8.RuneCountInString(paper.ExternalID) > 200 {
			return Error(422, "论文缺少有效的来源编号")
		}
		if seen[paper.ExternalID] {
			return Error(422, "同一次导入中存在重复论文")
		}
		seen[paper.ExternalID] = true
		if paper.Title == "" || utf8.RuneCountInString(paper.Title) > 300 {
			return Error(422, "论文标题无效")
		}
		if utf8.RuneCountInString(paper.Abstract) > 800 {
			paper.Abstract = trimRunes(paper.Abstract, 800)
		}
		if utf8.RuneCountInString(paper.Venue) > 80 {
			paper.Venue = trimRunes(paper.Venue, 80)
		}
		if utf8.RuneCountInString(paper.Year) > 8 {
			paper.Year = trimRunes(paper.Year, 8)
		}
		address, e := normalizeFastNewsURL(paper.URL)
		if e != nil {
			return e
		}
		paper.URL = address
	}
	user, workspace, e := a.fastNewsAccount(r.Context(), strings.TrimSpace(body.Subject))
	if e != nil {
		return e
	}
	if _, e = a.Store.One(`SELECT id FROM knowledge_bases WHERE id=? AND workspace_id=?`, body.KnowledgeBaseID, workspace); e != nil {
		if e == sql.ErrNoRows {
			return Error(422, "知识库不存在或不属于该账号")
		}
		return e
	}
	organize := false
	if body.Organize != nil {
		organize = *body.Organize
	}
	depth, e := a.Store.One(`SELECT count(*) n FROM jobs WHERE workspace_id=? AND state IN ('queued','running')`, workspace)
	if e != nil {
		return e
	}
	if Num(depth["n"]) >= jobQueueCap {
		return Error(429, "任务队列已满，请稍后重试")
	}
	results := make([]Row, 0, len(body.Papers))
	batchPapers := make([]Row, 0, len(body.Papers))
	for _, paper := range body.Papers {
		authors := make([]any, 0, len(paper.Authors))
		for _, name := range paper.Authors {
			if name = strings.TrimSpace(name); name != "" {
				authors = append(authors, name)
			}
		}
		receipt, e := a.Store.IntakeFastNews(workspace, Row{
			"title":       paper.Title,
			"authors":     authors,
			"abstract":    paper.Abstract,
			"url":         paper.URL,
			"venue":       paper.Venue,
			"year":        paper.Year,
			"external_id": paper.ExternalID,
		})
		if e != nil {
			return e
		}
		paperID := Str(receipt["id"])
		if _, e = a.Store.DB.Exec(`INSERT INTO knowledge_papers VALUES(?,?,?,?) ON CONFLICT DO NOTHING`, body.KnowledgeBaseID, paperID, "fastnews", Now()); e != nil {
			return e
		}
		if _, e = a.Store.DB.Exec(`UPDATE jobs SET state='queued',attempts=0,error=NULL,error_code=NULL,available=?,lease_owner=NULL,lease_until=NULL,updated=? WHERE workspace_id=? AND dedupe_key=? AND state IN ('failed','cancelled')`, Now(), Now(), workspace, "fastnews-import:"+paperID+":"+body.KnowledgeBaseID); e != nil {
			return e
		}
		pdf := "queued"
		if paper.URL == "" {
			pdf = "no_url"
		}
		if row, e := a.Store.One(`SELECT active_version FROM papers WHERE id=?`, paperID); e == nil && Str(row["active_version"]) != "" {
			pdf = "has_pdf"
		}
		results = append(results, Row{"external_id": paper.ExternalID, "paper_id": paperID, "created": receipt["created"], "pdf": pdf})
		batchPapers = append(batchPapers, Row{"paper_id": paperID, "external_id": paper.ExternalID, "url": paper.URL})
	}
	job, e := a.Store.Enqueue(Principal{UserID: user, WorkspaceID: workspace}, "import_fastnews", Row{
		"knowledge_base_id": body.KnowledgeBaseID,
		"organize":          organize,
		"papers":            batchPapers,
	}, "fastnews-batch:"+key, body.KnowledgeBaseID, "", false)
	if e != nil {
		return e
	}
	if _, e = a.Store.DB.Exec(`UPDATE jobs SET max_attempts=10000 WHERE id=?`, job["id"]); e != nil {
		return e
	}
	JSON(w, 200, Row{"knowledge_base_id": body.KnowledgeBaseID, "batch_job_id": job["id"], "results": results})
	return nil
}

func queueFull(e error) bool {
	var httpErr *HTTPError
	return errors.As(e, &httpErr) && httpErr.Status == 429
}

// executeFastNewsImport is the orchestrator: it fans out per-paper import_url
// jobs while the workspace queue has room, then re-schedules itself until every
// child has settled.
func executeFastNewsImport(ctx context.Context, s *Store, job Row, owner string, payload Row) error {
	knowledgeBaseID := Str(payload["knowledge_base_id"])
	organize, _ := payload["organize"].(bool)
	principal := Principal{UserID: Str(job["user_id"]), WorkspaceID: Str(job["workspace_id"])}
	done := []Row{}
	failed := []Row{}
	pending := 0
	blocked := false
	depth, e := s.One(`SELECT count(*) n FROM jobs WHERE workspace_id=? AND state IN ('queued','running')`, principal.WorkspaceID)
	if e != nil {
		return e
	}
	occupancy := int(Num(depth["n"]))
	for _, paper := range snapshotRows(payload["papers"]) {
		paperID := Str(paper["paper_id"])
		externalID := Str(paper["external_id"])
		if paperID == "" {
			continue
		}
		row, e := s.One(`SELECT active_version FROM papers WHERE id=? AND workspace_id=?`, paperID, principal.WorkspaceID)
		if e != nil && e != sql.ErrNoRows {
			return e
		}
		if row != nil && Str(row["active_version"]) != "" {
			done = append(done, Row{"paper_id": paperID, "external_id": externalID, "pdf": "has_pdf"})
			continue
		}
		key := "fastnews-import:" + paperID + ":" + knowledgeBaseID
		child, e := s.One(`SELECT id,state,error FROM jobs WHERE workspace_id=? AND dedupe_key=?`, principal.WorkspaceID, key)
		if e == nil {
			switch Str(child["state"]) {
			case "succeeded":
				done = append(done, Row{"paper_id": paperID, "external_id": externalID, "pdf": "downloaded"})
			case "failed", "cancelled", "needs_attention":
				failed = append(failed, Row{"paper_id": paperID, "external_id": externalID, "state": Str(child["state"]), "job_id": Str(child["id"])})
			default:
				pending++
			}
			continue
		}
		if e != sql.ErrNoRows {
			return e
		}
		address := Str(paper["url"])
		if address == "" {
			done = append(done, Row{"paper_id": paperID, "external_id": externalID, "pdf": "no_url"})
			continue
		}
		if blocked || occupancy >= importFanoutLimit {
			blocked = true
			pending++
			continue
		}
		_, e = s.Enqueue(principal, "import_url", Row{
			"url":          address,
			"paper_id":     paperID,
			"knowledge_id": knowledgeBaseID,
			"origin":       "fastnews",
			"source":       "fastnews",
			"external_id":  externalID,
			"organize":     organize,
		}, key, paperID, "", false)
		if e != nil {
			if queueFull(e) {
				blocked = true
				pending++
				continue
			}
			return e
		}
		occupancy++
		pending++
	}
	if pending > 0 {
		_, e := s.DB.Exec(`UPDATE jobs SET state='queued',attempts=0,available=?,lease_owner=NULL,lease_until=NULL,updated=? WHERE id=? AND lease_owner=? AND state='running'`, Now()+60, Now(), job["id"], owner)
		return e
	}
	return s.Transaction(func(tx *sql.Tx) error {
		if e := assertLease(tx, job, owner); e != nil {
			return e
		}
		return completeJob(tx, job, Row{"knowledge_base_id": knowledgeBaseID, "done": done, "failed": failed})
	})
}
