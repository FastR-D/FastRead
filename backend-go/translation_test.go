package fastread

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTranslationResumesAcrossBatchesAndKeepsSourceAlignment(t *testing.T) {
	s := testStore(t)
	p, token := testUser(t, s, "translate@example.org", false)
	_, other := testUser(t, s, "other-translate@example.org", false)
	doc := seedDocument(t, s, p, "Memory use")
	path := "/api/papers/" + Str(doc["paper_id"]) + "/versions/" + Str(doc["version_id"]) + "/translation"
	a := readingApp(s)
	for _, page := range []int{1, 2} {
		_, err := s.DB.Exec("UPDATE pages SET text=? WHERE version_id=? AND number=?", strings.Repeat(evidenceText+"\n\n", 25), doc["version_id"], page)
		if err != nil {
			t.Fatal(err)
		}
	}
	calls := 0
	dispatched := map[string]int{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer test-model-secret" {
			t.Error("unexpected provider request")
		}
		var request struct{ Messages []struct{ Content string } }
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil || len(request.Messages) != 2 {
			t.Error("invalid model messages", err)
			return
		}
		data := Object(request.Messages[1].Content)
		segments := snapshotRows(data["segments"])
		calls++
		dispatched[Str(segments[0]["id"])]++
		if calls == 1 && (data["next"] == nil || data["title"] != "Memory use") {
			t.Error("missing forward context")
		}
		if calls > 1 && (data["previous"] == nil || data["glossary"].(map[string]any)["memory"] != "内存") {
			t.Error("missing carried context")
		}
		translated := []Row{}
		// Return out of order to exercise ID alignment; omit one ID in the second batch.
		for i := len(segments) - 1; i >= 0; i-- {
			if calls == 2 && i == 0 {
				continue
			}
			translated = append(translated, Row{"id": segments[i]["id"], "zh": "译文" + Str(segments[i]["id"])})
		}
		result := Row{"translations": translated, "terms": []Row{{"en": "memory", "zh": "内存"}}}
		JSON(w, 200, Row{"choices": []Row{{"message": Row{"content": Encode(result)}}}})
	}))
	defer server.Close()
	provider, _ := modelFixture(t, s, p, "")
	if _, err := s.DB.Exec("UPDATE providers SET base_url=? WHERE id=?", server.URL+"/v1", provider); err != nil {
		t.Fatal(err)
	}
	start := func() Row {
		r := httptest.NewRequest("POST", path, bytes.NewBufferString(Encode(Row{"provider_id": provider, "model": "test-model"})))
		r.AddCookie(&http.Cookie{Name: "fastread_session", Value: token})
		r.Header.Set("X-CSRF-Token", p.CSRF)
		r.Header.Set("Idempotency-Key", UID())
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != 202 {
			t.Fatal(w.Code, w.Body.String())
		}
		return decodeResponse(t, w)
	}
	if w := call(a, "GET", path, other, "", nil); w.Code != 404 {
		t.Fatal("foreign workspace access", w.Code)
	}
	if w := call(a, "GET", strings.Replace(path, Str(doc["version_id"]), UID(), 1), token, "", nil); w.Code != 404 {
		t.Fatal("unrelated version access", w.Code)
	}
	first := start()
	if start()["id"] != first["id"] {
		t.Fatal("duplicate billable job")
	}
	job, err := claimJob(s, "test-worker", 1)
	if err != nil || job == nil {
		t.Fatal(err)
	}
	err = ExecuteJob(context.Background(), s, job, "test-worker")
	if err == nil {
		t.Fatal("accepted missing passage")
	}
	failJob(s, job, "test-worker", err)
	// An earlier attempt with another provider or model cannot supply any of this translation.
	for _, prior := range [][2]string{{"another-provider", "test-model"}, {provider, "another-model"}} {
		if _, err := s.DB.Exec("INSERT INTO translation_batches VALUES(?,?,?,?,?,?)", doc["version_id"], prior[0], prior[1], 0, `[{"id":1,"zh":"other provider"}]`, `{}`); err != nil {
			t.Fatal(err)
		}
	}
	if start()["id"] == first["id"] {
		t.Fatal("retry returned failed job")
	}
	job, err = claimJob(s, "test-worker", 1)
	if err != nil || job == nil {
		t.Fatal(err)
	}
	if err = ExecuteJob(context.Background(), s, job, "test-worker"); err != nil {
		t.Fatal(err)
	}
	if calls != 3 || dispatched["1"] != 1 {
		t.Fatal("replayed completed model batch", dispatched)
	}
	view := decodeResponse(t, call(a, "GET", path, token, "", nil))
	segments := snapshotRows(view["segments"])
	if view["state"] != "succeeded" || len(segments) != 50 || start()["id"] != job["id"] {
		t.Fatal("translation not persisted and reused")
	}
	for i, segment := range segments {
		if segment["zh"] != "译文"+Str(i+1) || segment["source"] != evidenceText || int(Num(segment["page"])) != 1+i/25 {
			t.Fatal("incorrect passage alignment", i, segment)
		}
	}
}
