package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"
)

// The plugin ABI buffers each reply. Page one native stream, not the log files: Bili
// keeps ownership of rotation, filtering, decompression and generation ordering.
const panelLogRoute = "/__bili/panel-log-export"
const logPageSize = 384 << 10
const maxLogExport = 512 << 20

var logSlots = make(chan struct{}, 2)
var logMu sync.Mutex
var logPages = make(map[string]*logTransfer)
var logHTTP = http.Client{Transport: panelHTTP.Transport, CheckRedirect: panelHTTP.CheckRedirect}

type logTransfer struct {
	origin     string
	body       io.ReadCloser
	cancel     context.CancelFunc
	bytes      int64
	incomplete int
	timer      *time.Timer
}

func (t *logTransfer) close() { t.cancel(); _ = t.body.Close(); <-logSlots }
func logDownloadPage(origin string, u *url.URL) ([]byte, error) {
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return panelError(400, "Invalid log export request")
	}
	var t *logTransfer
	if q.Has("cursor") {
		token := q.Get("cursor")
		if len(q) != 1 || len(q["cursor"]) != 1 || len(token) != 26 {
			return panelError(400, "Invalid log cursor")
		}
		logMu.Lock()
		t = logPages[token]
		if t != nil && t.origin == origin {
			delete(logPages, token)
			t.timer.Stop()
		} else {
			t = nil
		}
		logMu.Unlock()
		if t == nil {
			return panelError(410, "Log export expired. Start the download again.")
		}
	} else {
		for k, v := range q {
			if len(v) != 1 {
				return panelError(400, "Invalid log option")
			}
			switch k {
			case "raw", "all", "lines", "ctx", "win", "q":
			default:
				return panelError(400, "Unknown log option")
			}
		}
		if q.Get("raw") != "1" || len(u.RawQuery) > 8192 || (q.Has("all") && (q.Get("all") != "1" || len(q) != 2)) {
			return panelError(400, "Invalid raw log export")
		}
		select {
		case logSlots <- struct{}{}:
		default:
			return panelError(429, "Another log export is running. Retry shortly.")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		req, err := http.NewRequestWithContext(ctx, "GET", origin+"/__bili/logs?"+q.Encode(), nil)
		if err != nil {
			cancel()
			<-logSlots
			return panelError(400, "Invalid log source")
		}
		res, err := logHTTP.Do(req)
		if err != nil {
			cancel()
			<-logSlots
			return panelError(502, "Bili log export unavailable")
		}
		t = &logTransfer{origin: origin, body: res.Body, cancel: cancel}
		if res.StatusCode != 200 {
			t.close()
			return panelError(502, "Bili did not return a log file")
		}
		if n, e := strconv.Atoi(res.Header.Get("X-Bili-Log-Incomplete")); e == nil && n > 0 {
			t.incomplete = n
		}
	}
	b, e := io.ReadAll(io.LimitReader(t.body, logPageSize))
	n := len(b)
	if e != nil {
		t.close()
		return panelError(502, "Log stream interrupted; no complete download is available")
	}
	t.bytes += int64(n)
	if t.bytes > maxLogExport {
		t.close()
		return panelError(413, "Log export exceeds 512 MiB. Narrow the log filter.")
	}
	next := ""
	switch {
	case n < logPageSize:
		t.close()
	default:
		next = rand.Text()
		token := next
		logMu.Lock()
		logPages[token] = t
		t.timer = time.AfterFunc(30*time.Second, func() {
			logMu.Lock()
			owned := logPages[token] == t
			if owned {
				delete(logPages, token)
			}
			logMu.Unlock()
			if owned {
				t.close()
			}
		})
		logMu.Unlock()
	}
	result, _ := json.Marshal(struct {
		Data       []byte `json:"data"`
		Next       string `json:"next"`
		Incomplete int    `json:"incomplete"`
	}{b[:n], next, t.incomplete})
	return panelReply(200, "application/json", result)
}
