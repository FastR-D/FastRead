package fastread

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

var arxivPaperPath = regexp.MustCompile(`^/(?:abs|pdf)/(\d{4}\.\d{4,5}|[a-z-]+/\d{7})(?:v\d+)?(?:\.pdf)?/?$`)

// Keep a citation and its eventual document under the same paper ID.
func citationIdentities(meta Row) []string {
	doi := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(Str(meta["doi"]))), "https://doi.org/")
	var arxiv, addresses []string
	for _, field := range []string{"source_url", "url"} {
		u, e := url.Parse(Str(meta[field]))
		if e != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
			continue
		}
		u.Fragment = ""
		u.Host = strings.ToLower(u.Host)
		switch u.Hostname() {
		case "doi.org", "dx.doi.org":
			if doi == "" {
				doi = strings.ToLower(strings.TrimPrefix(u.Path, "/"))
			}
		case "arxiv.org", "www.arxiv.org", "export.arxiv.org":
			if m := arxivPaperPath.FindStringSubmatch(u.Path); len(m) > 1 && len(arxiv) == 0 {
				meta["arxiv_id"] = m[1]
				arxiv = append(arxiv, "arxiv:"+m[1])
			}
		}
		key := fmt.Sprintf("url:%x", sha256.Sum256([]byte(u.String())))
		if len(addresses) == 0 || addresses[0] != key {
			addresses = append(addresses, key)
		}
	}
	keys := []string{}
	if doi != "" {
		keys = append(keys, "doi:"+doi)
	}
	keys = append(keys, arxiv...)
	return append(keys, addresses...)
}

func resolveImportCitation(ctx context.Context, citation, payload Row) Row {
	for _, key := range []string{"title", "doi", "authors", "venue", "year", "abstract"} {
		if v := payload[key]; v != nil && Str(v) != "" {
			citation[key] = v
		}
	}
	if Str(citation["title"]) != "" {
		return citation
	}
	keys := citationIdentities(citation)
	if len(keys) == 0 || !strings.HasPrefix(keys[0], "doi:") {
		return nil
	}
	doi := strings.TrimPrefix(keys[0], "doi:")
	records, _ := searchRegistry(ctx, "crossref", doi, 5)
	for _, record := range records {
		if strings.EqualFold(Str(record["doi"]), doi) {
			record["url"] = citation["url"]
			return record
		}
	}
	return nil
}

func saveImportCitation(s *Store, job Row, owner string, citation Row, book string) error {
	keys := citationIdentities(citation)
	if len(keys) == 0 {
		return Error(422, "题录缺少可识别的来源")
	}
	workspace := Str(job["workspace_id"])
	return s.Transaction(func(tx *sql.Tx) error {
		if e := assertLease(tx, job, owner); e != nil {
			return e
		}
		var paper Row
		for _, key := range keys {
			row, e := One(tx, "SELECT p.id,p.active_version FROM paper_identities i JOIN papers p ON p.id=i.paper_id WHERE i.workspace_id=? AND i.identity=?", workspace, key)
			if e == sql.ErrNoRows {
				continue
			}
			if e != nil {
				return e
			}
			if paper != nil && Str(paper["id"]) != Str(row["id"]) {
				return Error(409, "论文标识存在冲突")
			}
			paper = row
		}
		id := UID()
		awaiting := true
		if paper == nil {
			citation["awaiting_file"] = true
			citation["page_count"] = 0
			citation["source"] = "bibliography"
			if _, e := tx.Exec("INSERT INTO papers(id,workspace_id,identity,title,metadata,created) VALUES(?,?,?,?,?,?)", id, workspace, keys[0], citation["title"], Encode(citation), Now()); e != nil {
				return e
			}
		} else {
			id = Str(paper["id"])
			awaiting = Str(paper["active_version"]) == ""
			if _, e := tx.Exec("UPDATE papers SET archived=0 WHERE id=?", id); e != nil {
				return e
			}
		}
		for _, key := range keys {
			if _, e := tx.Exec("INSERT INTO paper_identities VALUES(?,?,?) ON CONFLICT DO NOTHING", workspace, key, id); e != nil {
				return e
			}
		}
		if book != "" {
			if _, e := One(tx, "SELECT id FROM knowledge_bases WHERE id=? AND workspace_id=?", book, workspace); e != nil {
				return e
			}
			if _, e := tx.Exec("INSERT INTO knowledge_papers VALUES(?,?,'manual',?) ON CONFLICT DO NOTHING", book, id, Now()); e != nil {
				return e
			}
		}
		return completeJob(tx, job, Row{"paper_id": id, "awaiting_file": awaiting, "deduplicated": paper != nil})
	})
}
