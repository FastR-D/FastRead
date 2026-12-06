package fastread

import (
	"database/sql"
	"errors"
	"net/http"
	"os"
)

// Notebook notes have a polymorphic owner rather than a foreign key. Lock
// that owner for both note creation and deletion so a concurrent note write
// cannot leave a note pointing at a deleted paper or collection.
func (s *Store) lockNoteOwner(tx *sql.Tx, workspace, scope, id string, includeArchived bool) error {
	query := "SELECT id FROM papers WHERE workspace_id=? AND id=?"
	switch scope {
	case "book":
		query = "SELECT id FROM knowledge_bases WHERE workspace_id=? AND id=?"
	case "paper":
		if !includeArchived {
			query += " AND archived=0"
		}
	default:
		return Error(422, "无效笔记范围")
	}
	if s.postgres {
		query += " FOR UPDATE"
	}
	_, err := One(tx, query, workspace, id)
	return err
}

// Imports and collection chats can reference a target in their payload even
// when their resource_id points at a different object.
func checkLibraryJobs(tx *sql.Tx, workspace, id string, book bool) error {
	jobs, err := Rows(tx, "SELECT resource_id,payload FROM jobs WHERE workspace_id=? AND state IN ('queued','running')", workspace)
	if err != nil {
		return err
	}
	for _, job := range jobs {
		payload := Object(job["payload"])
		if job["resource_id"] == id || payload["knowledge_id"] == id || payload["paper_id"] == id {
			return Error(409, "请等待相关任务完成后再删除")
		}
		if !book {
			for _, item := range stringList(payload["paper_ids"]) {
				if item == id {
					return Error(409, "请等待知识库问答完成后再删除论文")
				}
			}
			for _, item := range snapshotRows(payload["papers"]) {
				if item["id"] == id {
					return Error(409, "请等待知识库问答完成后再删除论文")
				}
			}
		}
	}
	return nil
}

func (a *App) deleteCollection(w http.ResponseWriter, r *http.Request, p Principal) error {
	id := r.PathValue("bid")
	err := a.Store.Transaction(func(tx *sql.Tx) error {
		if err := a.Store.lockNoteOwner(tx, p.WorkspaceID, "book", id, false); err != nil {
			return err
		}
		if err := checkLibraryJobs(tx, p.WorkspaceID, id, true); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM notebook_notes WHERE workspace_id=? AND scope='book' AND scope_id=?", p.WorkspaceID, id); err != nil {
			return err
		}
		for _, query := range []string{
			"DELETE FROM knowledge_messages WHERE knowledge_id=?",
			"DELETE FROM knowledge_papers WHERE knowledge_id=?",
			"DELETE FROM knowledge_bases WHERE id=?",
		} {
			if _, err := tx.Exec(query, id); err != nil {
				return err
			}
		}
		return nil
	})
	if err == nil {
		JSON(w, 200, Row{"deleted": true})
	}
	return err
}

func (a *App) deletePaper(w http.ResponseWriter, r *http.Request, p Principal) error {
	id := r.PathValue("pid")
	err := a.Store.Transaction(func(tx *sql.Tx) error {
		if err := a.Store.lockNoteOwner(tx, p.WorkspaceID, "paper", id, true); err != nil {
			return err
		}
		if err := checkLibraryJobs(tx, p.WorkspaceID, id, false); err != nil {
			return err
		}
		var active int
		if err := tx.QueryRow("SELECT count(*) FROM jobs WHERE workspace_id=? AND state IN ('queued','running') AND resource_id IN (SELECT id FROM conversations WHERE paper_id=?)", p.WorkspaceID, id).Scan(&active); err != nil {
			return err
		}
		if active > 0 {
			return Error(409, "请等待论文问答完成后再删除")
		}
		if _, err := tx.Exec("DELETE FROM notebook_notes WHERE workspace_id=? AND scope='paper' AND scope_id=?", p.WorkspaceID, id); err != nil {
			return err
		}
		for _, query := range []string{
			"INSERT INTO pending_pdf_deletions(file_path) SELECT DISTINCT file_path FROM document_versions WHERE paper_id=? AND file_path IS NOT NULL AND file_path<>'' ON CONFLICT DO NOTHING",
			"DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE paper_id=?)",
			"DELETE FROM conversations WHERE paper_id=?",
			"DELETE FROM report_versions WHERE paper_id=?",
			"DELETE FROM reading_annotations WHERE paper_id=?",
			"DELETE FROM paper_insights WHERE paper_id=?",
			"DELETE FROM paper_tags WHERE paper_id=?",
			"DELETE FROM paper_identities WHERE paper_id=?",
			"DELETE FROM knowledge_papers WHERE paper_id=?",
			"UPDATE topic_evidence SET paper_id=NULL,version_id=NULL WHERE paper_id=?",
			"UPDATE topic_evidence SET version_id=NULL WHERE version_id IN (SELECT id FROM document_versions WHERE paper_id=?)",
			"DELETE FROM pages WHERE version_id IN (SELECT id FROM document_versions WHERE paper_id=?)",
			"DELETE FROM evidence_chunks WHERE version_id IN (SELECT id FROM document_versions WHERE paper_id=?)",
			"DELETE FROM document_versions WHERE paper_id=?",
			"DELETE FROM migration_records WHERE paper_id=?",
			"DELETE FROM papers WHERE id=?",
		} {
			if _, err := tx.Exec(query, id); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	a.Store.cleanupDeletedPDFs()
	JSON(w, 200, Row{"deleted": true})
	return nil
}

// Unlink only files whose last database reference was removed in a committed
// transaction. Keep failed unlinks queued for the next deletion or startup.
func (s *Store) cleanupDeletedPDFs() {
	paths, err := s.All("SELECT file_path FROM pending_pdf_deletions")
	if err != nil {
		return
	}
	for _, row := range paths {
		path := Str(row["file_path"])
		_ = s.Transaction(func(tx *sql.Tx) error {
			var references int
			if err := tx.QueryRow("SELECT count(*) FROM document_versions WHERE file_path=?", path).Scan(&references); err != nil {
				return err
			}
			if references == 0 {
				fullPath, err := fileInside(s.Root, path)
				if err != nil {
					return err
				}
				if err = os.Remove(fullPath); err != nil && !errors.Is(err, os.ErrNotExist) {
					return err
				}
			}
			_, err := tx.Exec("DELETE FROM pending_pdf_deletions WHERE file_path=?", path)
			return err
		})
	}
}
