package fastread

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestTelemetryAuthenticatedDelivery(t *testing.T) {
	var events []activityEvent
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, secret, ok := r.BasicAuth()
		id, _ = url.QueryUnescape(id)
		secret, _ = url.QueryUnescape(secret)
		if !ok || id != "read" || secret != "secret+%: space" {
			t.Error("invalid OAuth credentials")
		}
		var body struct {
			Events []activityEvent `json:"events"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		events = append(events, body.Events...)
		w.WriteHeader(202)
	}))
	defer upstream.Close()
	t.Setenv("FASTREAD_FASTCAS_ISSUER", upstream.URL)
	t.Setenv("FASTREAD_FASTCAS_CLIENT_ID", "read")
	t.Setenv("FASTREAD_FASTCAS_CLIENT_SECRET", "secret+%: space")
	s := testStore(t)
	user, token := testUser(t, s, "activity@example.test", false)
	_, err := s.DB.Exec("INSERT INTO fastcas_links(id,issuer,client_id,user_id,subject,state,version,payload) VALUES('activity-link',?,'read',?,'central-subject','active',1,'{}')", upstream.URL, user.UserID)
	if err != nil {
		t.Fatal(err)
	}
	a := NewApp(s)
	body := Row{"metric_type": "active_seconds", "value": 7, "subject": "forged"}
	if w := call(a, "POST", "/api/telemetry/activity", "", "", body); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := call(a, "POST", "/api/telemetry/activity", token, "wrong", body); w.Code != 403 {
		t.Fatal(w.Code)
	}
	if w := call(a, "POST", "/api/telemetry/activity", token, user.CSRF, body); w.Code != 202 {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, body := range []Row{{"metric_type": "active_seconds", "value": 301}, {"metric_type": "active_seconds", "value": 0}, {"metric_type": "papers_read", "value": 1}} {
		if w := call(a, "POST", "/api/telemetry/activity", token, user.CSRF, body); w.Code != 422 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	a.Close()
	if len(events) != 1 || events[0].Subject != "central-subject" || events[0].Value != 7 || events[0].Unit != "seconds" {
		t.Fatalf("incorrect delivery: %+v", events)
	}
}
