// Package telemetry provides bounded, best-effort reporting without delaying requests.
package fastread

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"os"
)

type activityEvent struct {
	IdempotencyKey string    `json:"idempotency_key"`
	Subject        string    `json:"subject"`
	Module         string    `json:"module"`
	MetricType     string    `json:"metric_type"`
	Value          int64     `json:"value"`
	Unit           string    `json:"unit"`
	ResourceID     string    `json:"resource_id,omitempty"`
	OccurredAt     time.Time `json:"occurred_at"`
}
type activityReporter struct {
	issuer, clientID, secret string
	eventsHTTP               *http.Client
	resolve                  func(context.Context, string) string
	mu                       sync.Mutex
	queue                    []activityEvent
	running, closed          bool
	workers                  sync.WaitGroup
}

func newActivityReporter(store *Store) *activityReporter {
	issuer := strings.TrimRight(os.Getenv("FASTREAD_FASTCAS_ISSUER"), "/")
	clientID, secret := os.Getenv("FASTREAD_FASTCAS_CLIENT_ID"), os.Getenv("FASTREAD_FASTCAS_CLIENT_SECRET")
	return &activityReporter{issuer: issuer, clientID: clientID, secret: secret,
		resolve: func(ctx context.Context, userID string) string {
			var subject string
			err := store.DB.QueryRowContext(ctx, "SELECT l.subject FROM fastcas_links l JOIN users u ON u.id=l.user_id WHERE l.issuer=? AND l.client_id=? AND l.user_id=? AND l.state='active' AND u.disabled=0", issuer, clientID, userID).Scan(&subject)
			if err != nil {
				return ""
			}
			return subject
		}, eventsHTTP: &http.Client{Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}
func (c *activityReporter) Configured() bool {
	return c != nil && c.issuer != "" && c.clientID != "" && c.secret != ""
}

// Emit never waits on network I/O. A full queue drops new events; telemetry must
// not exhaust resources or interfere with the application during an outage.
func (c *activityReporter) Emit(e activityEvent) {
	if !c.Configured() || e.Subject == "" {
		return
	}
	if e.IdempotencyKey == "" {
		var key [16]byte
		if _, err := rand.Read(key[:]); err != nil {
			return
		}
		e.IdempotencyKey = hex.EncodeToString(key[:])
	}
	if e.OccurredAt.IsZero() {
		e.OccurredAt = time.Now().UTC()
	}
	if e.Unit == "" {
		e.Unit = "count"
		if e.MetricType == "active_seconds" {
			e.Unit = "seconds"
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || len(c.queue) >= 1000 {
		return
	}
	c.queue = append(c.queue, e)
	if !c.running {
		c.running = true
		c.workers.Add(1)
		go c.run()
	}
}
func (c *activityReporter) run() {
	defer c.workers.Done()
	timer := time.NewTimer(500 * time.Millisecond)
	defer timer.Stop()
	<-timer.C
	for {
		c.mu.Lock()
		if len(c.queue) == 0 {
			c.running = false
			c.mu.Unlock()
			return
		}
		n := min(len(c.queue), 100)
		batch := append([]activityEvent(nil), c.queue[:n]...)
		c.queue = c.queue[n:]
		c.mu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		resolved := make([]activityEvent, 0, len(batch))
		for _, event := range batch {
			event.Subject = c.resolve(ctx, event.Subject)
			if event.Subject != "" {
				resolved = append(resolved, event)
			}
		}
		cancel()
		if len(resolved) == 0 {
			continue
		}
		payload, _ := json.Marshal(struct {
			Events []activityEvent `json:"events"`
		}{resolved})
		// Best effort, with no unbounded retries during a provider outage.
		req, err := http.NewRequest(http.MethodPost, c.issuer+"/api/v1/telemetry/events", bytes.NewReader(payload))
		if err != nil {
			continue
		}
		req.SetBasicAuth(url.QueryEscape(c.clientID), url.QueryEscape(c.secret))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-FastCAS-Activity-Aggregation", "daily")
		if res, err := c.eventsHTTP.Do(req); err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
			res.Body.Close()
		}
	}
}

// Close stops accepting events and waits for the bounded queue to drain.
func (c *activityReporter) Close() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	c.workers.Wait()
}

func (a *App) Close() { a.telemetry.Close() }
func (a *App) RegisterTelemetry() {
	a.Handle("POST /api/telemetry/activity", func(w http.ResponseWriter, r *http.Request, p Principal) error {
		var in struct {
			Metric string `json:"metric_type"`
			Value  int64  `json:"value"`
		}
		if err := Decode(r, &in); err != nil {
			return err
		}
		if in.Metric != "active_seconds" || in.Value < 1 || in.Value > 300 {
			return Error(422, "活动指标无效")
		}
		a.telemetry.Emit(activityEvent{Subject: p.UserID, Module: "reader", MetricType: in.Metric, Value: in.Value})
		JSON(w, 202, Row{"ok": true})
		return nil
	})
}

// Successful domain operations only; polling, failed requests and credentials are excluded.
func (a *App) recordOperation(pattern string, r *http.Request, p Principal) {
	module, metric, key := "", "", ""
	resource := r.PathValue("pid")
	if resource == "" {
		resource = r.PathValue("paper_id")
	}
	switch pattern {
	case "GET /api/papers/{paper_id}":
		module, metric = "reader", "papers_read"
		key = "paper:" + p.UserID + ":" + resource + ":" + time.Now().UTC().Format("2006-01-02")
	case "PUT /api/papers/{paper_id}/summary", "POST /api/workspace-notes", "PUT /api/workspace-notes/{nid}":
		module, metric = "notes", "edits_count"
	case "POST /api/papers/{pid}/annotations":
		module, metric = "annotations", "annotations_created"
	case "POST /api/conversations/{cid}/messages", "POST /api/knowledge-bases/{bid}/messages", "POST /api/papers/{pid}/reports":
		module, metric = "ai_assistant", "ai_runs"
	case "GET /api/papers/{pid}/export":
		module, metric = "reader", "exports_count"
	case "POST /api/integrations/fastwrite/sync":
		module, metric = "notes", "notes_synced"
	}
	if metric != "" {
		a.telemetry.Emit(activityEvent{Subject: p.UserID, Module: module, MetricType: metric, Value: 1, ResourceID: resource, IdempotencyKey: key})
	}
}
