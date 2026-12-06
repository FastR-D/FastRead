package fastread

import (
	"context"
	"database/sql"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestImportCitationWithoutDownload(t *testing.T) {
	s := testStore(t)
	p, _ := testUser(t, s, "import@example.org", false)
	book := UID()
	if _, err := s.DB.Exec("INSERT INTO knowledge_bases VALUES(?,?,?,?,?)", book, p.WorkspaceID, "Batch", "", Now()); err != nil {
		t.Fatal(err)
	}
	const page = `<html><head><meta content="Evidence &amp; Methods" name="citation_title">
	<meta name="citation_doi" content="10.1234/import"><meta name="citation_author" content="O'Neil">
	<meta name="citation_pdf_url" content="/unavailable.pdf"></head></html>`
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	http.DefaultTransport = repositoryTransport(func(r *http.Request) (*http.Response, error) {
		status, body := 200, page
		if r.URL.Path == "/unavailable.pdf" {
			status, body = 403, ""
		}
		return &http.Response{StatusCode: status, Header: http.Header{}, Request: r, Body: io.NopCloser(strings.NewReader(body))}, nil
	})
	importURL := func(payload Row) Row {
		t.Helper()
		payload["allow_metadata_only"] = true
		payload["knowledge_id"] = book
		job := queuedJob(t, s, p, "import_url", payload, "", "", false)
		if err := ExecuteJob(context.Background(), s, job, "test-worker"); err != nil {
			t.Fatal(err)
		}
		row, err := s.One("SELECT result,state FROM jobs WHERE id=?", job["id"])
		if err != nil || row["state"] != "succeeded" {
			t.Fatal(row, err)
		}
		return Object(row["result"])
	}
	first := importURL(Row{"url": "https://93.184.216.34/paper"})
	id := Str(first["paper_id"])
	paper, err := s.One("SELECT * FROM papers WHERE id=?", id)
	if err != nil || first["awaiting_file"] != true || first["deduplicated"] != false || paper["title"] != "Evidence & Methods" || Str(paper["active_version"]) != "" || stringList(Object(paper["metadata"])["authors"])[0] != "O'Neil" {
		t.Fatal(first, paper, err)
	}
	// A search result with the same DOI but a different PDF link reuses the citation.
	again := importURL(Row{"url": "https://93.184.216.34/unavailable.pdf", "title": "Other spelling", "doi": "10.1234/import"})
	if again["paper_id"] != id || again["deduplicated"] != true || again["awaiting_file"] != true {
		t.Fatal(again)
	}
	var document Row
	err = s.Transaction(func(tx *sql.Tx) error {
		var e error
		document, e = s.ingestDocument(tx, p.WorkspaceID, Row{"doi": "10.1234/import", "title": "PDF"}, []Row{{"page": 1, "text": evidenceText}}, "files/sample.pdf", "")
		return e
	})
	if err != nil || document["paper_id"] != id {
		t.Fatal(document, err)
	}
	last := importURL(Row{"url": "https://93.184.216.34/paper"})
	member, err := s.One("SELECT count(*) AS n FROM knowledge_papers WHERE knowledge_id=? AND paper_id=?", book, id)
	if err != nil || last["deduplicated"] != true || last["awaiting_file"] != false || Num(member["n"]) != 1 {
		t.Fatal(last, member, err)
	}
}
