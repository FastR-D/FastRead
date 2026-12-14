package fastread

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLibraryDeletionScopes(t *testing.T) {
	s := testStore(t)
	user, token := testUser(t, s, "library@example.org", false)
	other, otherToken := testUser(t, s, "other-library@example.org", false)
	a := readingApp(s)
	doc := seedDocument(t, s, user, "Shared paper")
	id := Str(doc["paper_id"])
	for _, book := range []string{"A", "B"} {
		if _, err := s.DB.Exec("INSERT INTO knowledge_bases VALUES(?,?,?,'original',?)", book, user.WorkspaceID, book, Now()); err != nil {
			t.Fatal(err)
		}
		if _, err := s.DB.Exec("INSERT INTO knowledge_papers VALUES(?,?,'manual',?)", book, id, Now()); err != nil {
			t.Fatal(err)
		}
	}
	for _, note := range []Row{{"scope": "book", "scope_id": "A"}, {"scope": "paper", "scope_id": id}} {
		note["content"] = "keep this scope's note"
		if w := call(a, "POST", "/api/workspace-notes", token, user.CSRF, note); w.Code != 201 {
			t.Fatal(w.Body.String())
		}
	}
	paperURL := "/api/papers/" + id
	bookURL := "/api/knowledge-bases/A"
	for _, route := range []string{bookURL, paperURL + "/permanent"} {
		if w := call(a, "DELETE", route, otherToken, other.CSRF, nil); w.Code != 404 {
			t.Fatalf("cross-workspace delete: %d %s", w.Code, w.Body.String())
		}
	}
	if w := call(a, "PATCH", bookURL, token, user.CSRF, Row{"description": "new question"}); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if w := call(a, "DELETE", paperURL, token, user.CSRF, nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	detail := decodeResponse(t, call(a, "GET", bookURL, token, "", nil))
	if detail["name"] != "A" || detail["member_count"] != 1.0 || detail["description"] != "new question" || len(detail["papers"].([]any)) != 0 {
		t.Fatalf("archived membership/description: %v", detail)
	}
	if w := call(a, "DELETE", bookURL, token, user.CSRF, nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if w := call(a, "POST", paperURL+"/restore", token, user.CSRF, nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	detail = decodeResponse(t, call(a, "GET", "/api/knowledge-bases/B", token, "", nil))
	if detail["member_count"] != 1.0 || len(detail["papers"].([]any)) != 1 {
		t.Fatal("other collection lost the paper", detail)
	}
	notes := decodeResponse(t, call(a, "GET", "/api/workspace-notes?scope=paper&scope_id="+id, token, "", nil))
	if len(notes["items"].([]any)) != 1 {
		t.Fatal("collection deletion removed paper note")
	}
	job, err := s.Enqueue(user, "knowledge_chat", Row{"papers": []Row{{"id": id}}}, "in-flight-chat", "B", "", false)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.Root, "files", "sample.pdf")
	if err = os.WriteFile(path, []byte("paper"), 0600); err != nil {
		t.Fatal(err)
	}
	if w := call(a, "DELETE", paperURL+"/permanent", token, user.CSRF, nil); w.Code != 409 {
		t.Fatalf("deleted an active chat snapshot: %d %s", w.Code, w.Body.String())
	}
	if _, err = os.Stat(path); err != nil {
		t.Fatal("failed delete removed the PDF", err)
	}
	if w := call(a, "POST", "/api/jobs/"+Str(job["id"])+"/cancel", token, user.CSRF, nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	// Another workspace references the same underlying file in this fixture.
	otherDoc := seedDocument(t, s, other, "Other paper")
	if w := call(a, "DELETE", paperURL+"/permanent", token, user.CSRF, nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if _, err = os.Stat(path); err != nil {
		t.Fatal("shared PDF removed", err)
	}
	if w := call(a, "GET", paperURL, token, "", nil); w.Code != 404 {
		t.Fatal("permanently deleted paper remains accessible")
	}
	if w := call(a, "DELETE", "/api/papers/"+Str(otherDoc["paper_id"])+"/permanent", otherToken, other.CSRF, nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("unreferenced file was not removed", err)
	}
	for _, query := range []string{"SELECT count(*) FROM notebook_notes", "SELECT count(*) FROM knowledge_papers", "SELECT count(*) FROM pending_pdf_deletions", "SELECT count(*) FROM pages"} {
		var n int
		if err = s.DB.QueryRow(query).Scan(&n); err != nil || n != 0 {
			t.Fatalf("dangling rows in %s: %d %v", query, n, err)
		}
	}
}
