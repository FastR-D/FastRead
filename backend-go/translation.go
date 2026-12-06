package fastread

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"
)

func (a *App) translationVersion(r *http.Request, p Principal) error {
	_, err := a.Store.One(`SELECT v.id FROM document_versions v JOIN papers p ON p.id=v.paper_id
		WHERE p.id=? AND p.workspace_id=? AND p.archived=0 AND v.id=?`, r.PathValue("pid"), p.WorkspaceID, r.PathValue("vid"))
	return err
}

func (a *App) startTranslation(w http.ResponseWriter, r *http.Request, p Principal) error {
	if err := a.translationVersion(r, p); err != nil {
		return err
	}
	body, err := readBody(r)
	if err != nil {
		return err
	}
	model, err := bodyModel(a, p, body)
	if err != nil {
		return err
	}
	pid, version := r.PathValue("pid"), r.PathValue("vid")
	model["version_id"] = version
	var job Row
	err = a.Store.Transaction(func(tx *sql.Tx) error {
		// Serialize simultaneous generation requests for this immutable document version.
		if _, err := tx.Exec("UPDATE document_versions SET fingerprint=fingerprint WHERE id=?", version); err != nil {
			return err
		}
		var err error
		job, err = One(tx, `SELECT * FROM jobs WHERE workspace_id=? AND resource_id=? AND version_id=?
			AND kind='translation' AND state IN ('succeeded','queued','running') ORDER BY created DESC LIMIT 1`, p.WorkspaceID, pid, version)
		if err == nil {
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		job, err = EnqueueTx(tx, p, "translation", model, r.Header.Get("Idempotency-Key"), pid, version, true)
		return err
	})
	return jobResponse(w, job, err)
}

func (a *App) readTranslation(w http.ResponseWriter, r *http.Request, p Principal) error {
	if err := a.translationVersion(r, p); err != nil {
		return err
	}
	version := r.PathValue("vid")
	job, err := a.Store.One(`SELECT * FROM jobs WHERE workspace_id=? AND resource_id=? AND version_id=?
		AND kind='translation' ORDER BY created DESC LIMIT 1`, p.WorkspaceID, r.PathValue("pid"), version)
	if errors.Is(err, sql.ErrNoRows) {
		JSON(w, 200, Row{"state": "new"})
		return nil
	}
	if err != nil {
		return err
	}
	view := JobView(job)
	model := Object(job["payload"])
	view["model"] = model["model"]
	if job["state"] == "succeeded" {
		rows, err := a.Store.All("SELECT content FROM translation_batches WHERE version_id=? AND provider_id=? AND model=? ORDER BY start_segment", version, model["provider_id"], model["model"])
		if err != nil {
			return err
		}
		var segments []any
		for _, row := range rows {
			segments = append(segments, Array(row["content"])...)
		}
		view["segments"] = segments
	}
	JSON(w, 200, view)
	return nil
}

var paragraphBreak = regexp.MustCompile(`\n[\t ]*\n+`)

func translationSegments(pages []Row) []Row {
	var segments []Row
	for _, page := range pages {
		for _, paragraph := range paragraphBreak.Split(strings.ReplaceAll(Str(page["text"]), "\r\n", "\n"), -1) {
			for _, source := range chunkText(paragraph, 1200) {
				segments = append(segments, Row{"id": len(segments) + 1, "page": page["page"], "source": source})
			}
		}
	}
	return segments
}

const translationPrompt = `Translate every numbered English passage in segments into fluent Simplified Chinese, preserving numbers, equations, qualifications, acronyms and citations. Use the paper title, neighboring passages, and the established glossary for context. Each ID must appear exactly once. Translate each complete passage, without summarizing or adding explanations. Output {"translations":[{"id":1,"zh":"..."}],"terms":[{"en":"...","zh":"..."}]}. Terms should contain only new, recurring scientific terms or acronyms from these passages. Do not translate the neighboring context again.`

func translatePaper(ctx context.Context, s *Store, job Row, owner string, payload, paper, document Row) error {
	version := Str(job["version_id"])
	segments := translationSegments(snapshotRows(document["pages"]))
	if len(segments) == 0 {
		return Error(422, "文档没有可提取的文字")
	}
	checkpoints, err := s.All("SELECT content,glossary FROM translation_batches WHERE version_id=? AND provider_id=? AND model=? ORDER BY start_segment", version, payload["provider_id"], payload["model"])
	if err != nil {
		return err
	}
	glossary := map[string]string{}
	start := 0
	for _, saved := range checkpoints {
		start += len(Array(saved["content"]))
		for en, zh := range Object(saved["glossary"]) {
			glossary[en] = Str(zh)
		}
	}
	for start < len(segments) {
		end, chars := start, 0
		for end < len(segments) && end-start < 32 {
			n := utf8.RuneCountInString(Str(segments[end]["source"]))
			if end > start && chars+n > 4000 {
				break
			}
			chars += n
			end++
		}
		input := Row{"title": paper["title"], "segments": segments[start:end], "glossary": glossary}
		if start > 0 {
			input["previous"] = segments[start-1]["source"]
		}
		if end < len(segments) {
			input["next"] = segments[end]["source"]
		}
		output, err := completeModel(ctx, s, job, owner, payload, translationPrompt, input)
		if err != nil {
			return err
		}
		aligned, err := alignTranslation(segments[start:end], snapshotRows(output["translations"]))
		if err != nil {
			return err
		}
		added := map[string]string{}
		for _, term := range snapshotRows(output["terms"]) {
			en, zh := strings.TrimSpace(Str(term["en"])), strings.TrimSpace(Str(term["zh"]))
			if en != "" && zh != "" && len(en) <= 160 && len(zh) <= 240 && len(glossary) < 160 && glossary[en] == "" {
				glossary[en], added[en] = zh, zh
			}
		}
		err = s.Transaction(func(tx *sql.Tx) error {
			if err := assertLease(tx, job, owner); err != nil {
				return err
			}
			if _, err := tx.Exec("INSERT INTO translation_batches VALUES(?,?,?,?,?,?)", version, payload["provider_id"], payload["model"], start, Encode(aligned), Encode(added)); err != nil {
				return err
			}
			progress := Row{"translated": end, "total": len(segments), "version_id": version}
			_, err := tx.Exec("UPDATE jobs SET result=?,deadline=?,updated=? WHERE id=?", Encode(progress), Now()+900, Now(), job["id"])
			return err
		})
		if err != nil {
			return err
		}
		start = end
	}
	return s.Transaction(func(tx *sql.Tx) error {
		if err := assertLease(tx, job, owner); err != nil {
			return err
		}
		return completeJob(tx, job, Row{"translated": len(segments), "total": len(segments), "paper_id": paper["id"], "version_id": version})
	})
}

func alignTranslation(source, output []Row) ([]Row, error) {
	translations := map[string]string{}
	for _, row := range output {
		id := Str(row["id"])
		zh, ok := row["zh"].(string)
		zh = strings.TrimSpace(zh)
		if !ok || zh == "" || translations[id] != "" {
			return nil, errors.New("invalid or duplicate translated segment")
		}
		translations[id] = zh
	}
	if len(source) != len(translations) {
		return nil, errors.New("incomplete translation")
	}
	aligned := make([]Row, 0, len(source))
	for _, row := range source {
		zh := translations[Str(row["id"])]
		if zh == "" {
			return nil, errors.New("missing translated segment")
		}
		aligned = append(aligned, Row{"id": row["id"], "page": row["page"], "source": row["source"], "zh": zh})
	}
	return aligned, nil
}
