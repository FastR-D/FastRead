package fastread

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestImportPDFKeepsByteDistinctVersions(t *testing.T) {
	parser := os.Getenv("FASTREAD_PDFTOTEXT")
	if parser == "" {
		parser = "pdftotext"
	}
	if _, err := exec.LookPath(parser); err != nil {
		t.Skip("pdftotext is required for the worker import test")
	}
	s := testStore(t)
	p, _ := testUser(t, s, "versions-import@example.org", false)
	modelFixture(t, s, p, "")
	original := minimalPDF(evidenceText)
	moved := bytes.Replace(original, []byte("40 750 Td"), []byte("80 750 Td"), 1)
	response := original
	transport := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = transport })
	http.DefaultTransport = repositoryTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{}, Request: r, Body: io.NopCloser(bytes.NewReader(response))}, nil
	})
	// Run only the import under test. Its index and organize jobs stay queued.
	importFile := func(address string, data []byte) (Row, string) {
		t.Helper()
		payload := Row{}
		kind := "import_url"
		var file string
		if address == "" {
			kind = "import_pdf"
			file = "files/" + UID() + ".pdf"
			payload["path"] = file
			if err := os.WriteFile(filepath.Join(s.Root, file), data, 0600); err != nil {
				t.Fatal(err)
			}
		} else {
			payload["url"] = address
			response = data
		}
		job, err := s.Enqueue(p, kind, payload, UID(), "", "", false)
		if err != nil {
			t.Fatal(err)
		}
		if file == "" {
			file = "files/" + Str(job["id"]) + ".pdf"
		}
		if _, err := s.DB.Exec("UPDATE jobs SET state='running',lease_owner='worker',lease_until=?,deadline=? WHERE id=?", Now()+60, Now()+60, job["id"]); err != nil {
			t.Fatal(err)
		}
		if err := ExecuteJob(context.Background(), s, job, "worker"); err != nil {
			t.Fatal(err)
		}
		row, err := s.One("SELECT result FROM jobs WHERE id=?", job["id"])
		if err != nil {
			t.Fatal(err)
		}
		return Object(row["result"]), filepath.Join(s.Root, file)
	}
	first, firstPath := importFile("", original)
	if first["organize_job_id"] == nil {
		t.Fatal("expected an initial organize job", first)
	}
	// Reconstruct the old on-disk version format: only the text digest was
	// recorded and the legacy alias points to the same copy in files/.
	meta, pages, err := parsePDF(context.Background(), firstPath)
	if err != nil {
		t.Fatal(err)
	}
	legacyDigest := fmt.Sprintf("%x", sha256.Sum256([]byte(Encode(pages))))
	if _, err := s.DB.Exec("UPDATE document_versions SET fingerprint=?,metadata=? WHERE id=?", legacyDigest, Encode(meta), first["version_id"]); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec("DELETE FROM paper_identities WHERE paper_id=? AND identity LIKE 'pdf:%'", first["paper_id"]); err != nil {
		t.Fatal(err)
	}
	const address = "https://93.184.216.34/research/paper"
	repeat, repeatPath := importFile(address, original)
	if repeat["version_id"] != first["version_id"] || repeat["deduplicated"] != true || repeat["organize_job_id"] != nil {
		t.Fatal("legacy repeat", repeat)
	}
	if _, err := os.Stat(repeatPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("redundant copy was retained", err)
	}
	revised, revisedPath := importFile(address, moved)
	if revised["paper_id"] != first["paper_id"] || revised["version_id"] == first["version_id"] || revised["deduplicated"] != false || revised["organize_job_id"] == nil {
		t.Fatal("changed layout did not create a revision", revised)
	}
	for path, want := range map[string][]byte{firstPath: original, revisedPath: moved} {
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatal("immutable file changed", path, err)
		}
	}
	identical, identicalPath := importFile("", moved)
	if identical["version_id"] != revised["version_id"] || identical["deduplicated"] != true || identical["organize_job_id"] != nil {
		t.Fatal("identical bytes were not skipped", identical)
	}
	if _, err := os.Stat(identicalPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("identical upload was retained", err)
	}
	older, oldCopy := importFile("", original)
	if older["version_id"] != first["version_id"] || older["organize_job_id"] != nil {
		t.Fatal(older)
	}
	if _, err := os.Stat(oldCopy); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("redundant upload was retained", err)
	}
	paper, err := s.Paper(p.WorkspaceID, Str(first["paper_id"]))
	if err != nil || paper["active_version"] != revised["version_id"] {
		t.Fatal("older upload replaced current revision", paper, err)
	}
	separate := bytes.Replace(original, []byte("40 750 Td"), []byte("60 750 Td"), 1)
	other, _ := importFile("https://93.184.216.34/unrelated", separate)
	if other["paper_id"] == first["paper_id"] {
		t.Fatal("text alone merged unrelated links", other)
	}
	uploadedOther, _ := importFile("", separate)
	if uploadedOther["paper_id"] != other["paper_id"] || uploadedOther["deduplicated"] != true {
		t.Fatal("text alias overrode the exact binary match", uploadedOther)
	}
	row, err := s.One("SELECT count(*) AS n FROM jobs WHERE kind='organize' AND billable=1 AND resource_id=?", first["paper_id"])
	if err != nil || Num(row["n"]) != 2 {
		t.Fatal("unexpected paid jobs", row, err)
	}
	version, err := s.One("SELECT fingerprint FROM document_versions WHERE id=?", first["version_id"])
	if err != nil || Str(version["fingerprint"]) != legacyDigest {
		t.Fatal("legacy hash changed", version, err)
	}
}
