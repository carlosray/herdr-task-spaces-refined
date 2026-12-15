package hc

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fakeRPC(t *testing.T, result any) string {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "hc-rpc-probe")
	request := filepath.Join(dir, "request.json")
	raw, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "result": result})
	if err != nil {
		t.Fatal(err)
	}
	script := "#!/usr/bin/env python3\nimport json,os,sys\nrequest=json.loads(sys.stdin.readline())\nopen(os.environ['AUTOMATION_RPC_LOG'],'w').write(json.dumps(request))\nprint(os.environ['AUTOMATION_RPC_REPLY'],flush=True)\n"
	if err := os.WriteFile(bin, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HC_BIN", bin)
	t.Setenv("AUTOMATION_RPC_LOG", request)
	t.Setenv("AUTOMATION_RPC_REPLY", string(raw))
	return request
}
func TestEnsureSpacePrefersTheSavedID(t *testing.T) {
	log := fakeRPC(t, map[string]any{"value": map[string]any{"spaces": []map[string]string{{"id": "sp-known"}}}, "version": 8})
	id, err := (Client{}).EnsureSpace("ivm", "sp-known", "Original name", "/repo", "sp-new")
	if err != nil || id != "sp-known" {
		t.Fatalf("got=%v err=%v", id, err)
	}
	raw, _ := os.ReadFile(log)
	var req struct {
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		t.Fatal(err)
	}
	if req.Method != "doc.get" || req.Params["on"] != "ivm" || req.Params["name"] != "herdr-app" {
		t.Fatalf("wrong document target: %s", raw)
	}
}
func TestMissingDocumentDoesNotAuthorizeCreatingASpace(t *testing.T) {
	fakeRPC(t, map[string]any{"value": nil, "version": 0})
	id, err := (Client{}).EnsureSpace("", "sp-closed", "Dashboard", "/repo", "sp-new")
	if err == nil || id != "" {
		t.Fatalf("got=%v err=%v", id, err)
	}
}

func TestLauncherResolutionUsesSelectedMachineAndExecutableCheck(t *testing.T) {
	path := "/home/me/.local/bin/herdr-agent"
	log := fakeRPC(t, map[string]any{"code": 0, "stdout": base64.StdEncoding.EncodeToString([]byte(path + "\n")), "stderr": "", "timed_out": false, "truncated": false})
	got, err := (Client{}).AgentLauncherOn("ivm")
	if err != nil || got != path {
		t.Fatalf("path=%q err=%v", got, err)
	}
	raw, _ := os.ReadFile(log)
	var req struct {
		Method string `json:"method"`
		Params struct {
			On   string   `json:"on"`
			Argv []string `json:"argv"`
		} `json:"params"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		t.Fatal(err)
	}
	if req.Method != "machine.exec" || req.Params.On != "ivm" || len(req.Params.Argv) != 3 || !strings.Contains(req.Params.Argv[2], `[ -x "$p" ]`) {
		t.Fatalf("wrong launcher preflight: %s", raw)
	}
}
func TestMissingLauncherOrMalformedPathFailsClosed(t *testing.T) {
	for _, r := range []map[string]any{{"code": 1, "stdout": ""}, {"code": 0, "stdout": base64.StdEncoding.EncodeToString([]byte("relative/path\n"))}, {"code": 0, "stdout": base64.StdEncoding.EncodeToString([]byte("/valid\ninjected\n"))}} {
		t.Run("refused", func(t *testing.T) {
			fakeRPC(t, r)
			if path, err := (Client{}).AgentLauncherOn("ivm"); err == nil {
				t.Fatalf("invalid path accepted %q", path)
			}
		})
	}
}

func TestEnsureSpaceReusesMatchingNameInTargetDocument(t *testing.T) {
	fakeRPC(t, map[string]any{"value": map[string]any{"spaces": []map[string]string{
		{"id": "sp-reopened", "name": "Dashboard", "folder": "/repo"},
	}}, "version": 8})
	id, err := (Client{}).EnsureSpace("ivm", "sp-old", "Dashboard", "/repo", "sp-new")
	if err != nil || id != "sp-reopened" {
		t.Fatalf("got %q, err=%v", id, err)
	}
}

func TestEnsureSpaceCreatesNamedSpaceWithCAS(t *testing.T) {
	log := scriptedLayoutRPC(t,
		`{"result":{"version":8,"value":{"other":{"enabled":true},"spaces":[{"id":"sp-other","name":"Other","tabs":[]}]}}}`,
		`{"result":{"version":9}}`)
	id, err := (Client{}).EnsureSpace("ivm", "sp-old", "Dashboard", "/repo", "sp-new")
	if err != nil || id != "sp-new" {
		t.Fatalf("got %q, err=%v", id, err)
	}
	raw, _ := os.ReadFile(log)
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 2 {
		t.Fatalf("want get and set: %s", raw)
	}
	var set struct {
		Method string `json:"method"`
		Params struct {
			On      string `json:"on"`
			Version int    `json:"version"`
			Value   struct {
				Other  map[string]bool `json:"other"`
				Spaces []struct {
					ID     string `json:"id"`
					Name   string `json:"name"`
					Folder string `json:"folder"`
				} `json:"spaces"`
			} `json:"value"`
		} `json:"params"`
	}
	if err := json.Unmarshal([]byte(lines[1]), &set); err != nil {
		t.Fatal(err)
	}
	p := set.Params
	if set.Method != "doc.set" || p.On != "ivm" || p.Version != 8 || !p.Value.Other["enabled"] ||
		len(p.Value.Spaces) != 2 || p.Value.Spaces[0].ID != "sp-other" ||
		p.Value.Spaces[1].ID != "sp-new" || p.Value.Spaces[1].Name != "Dashboard" || p.Value.Spaces[1].Folder != "/repo" {
		t.Fatalf("wrong CAS write: %s", lines[1])
	}
}

func TestEnsureSpaceUsesPeerSpaceAfterCASConflict(t *testing.T) {
	log := scriptedLayoutRPC(t,
		`{"result":{"version":8,"value":{"spaces":[]}}}`,
		`{"error":{"message":"version conflict"}}`,
		`{"result":{"version":9,"value":{"spaces":[{"id":"sp-peer","name":"Dashboard","folder":"/repo"}]}}}`)
	id, err := (Client{}).EnsureSpace("ivm", "sp-old", "Dashboard", "/repo", "sp-new")
	raw, _ := os.ReadFile(log)
	if err != nil || id != "sp-peer" || strings.Count(string(raw), "doc.set") != 1 {
		t.Fatalf("got %q, err=%v, requests=%s", id, err, raw)
	}
}

func scriptedLayoutRPC(t *testing.T, replies ...string) string {
	t.Helper()
	log := filepath.Join(t.TempDir(), "rpc.jsonl")
	bin := filepath.Join(filepath.Dir(log), "hc")
	script := `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
request = json.loads(sys.stdin.readline())
path = Path(os.environ["AUTOMATION_RPC_LOG"])
past = path.read_text().splitlines() if path.exists() else []
with path.open("a") as out:
    out.write(json.dumps(request) + "\n")
reply = json.loads(os.environ["AUTOMATION_RPC_REPLIES"].splitlines()[len(past)])
print(json.dumps(dict(reply, jsonrpc="2.0", id=1)), flush=True)
`
	if err := os.WriteFile(bin, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HC_BIN", bin)
	t.Setenv("AUTOMATION_RPC_LOG", log)
	t.Setenv("AUTOMATION_RPC_REPLIES", strings.Join(replies, "\n"))
	return log
}

func TestEnsureSpaceRefusesAmbiguousNamesWithoutWriting(t *testing.T) {
	log := scriptedLayoutRPC(t, `{"result":{"version":8,"value":{"spaces":[{"id":"sp-a","name":"Dashboard","folder":"/a"},{"id":"sp-b","name":"Dashboard","folder":"/b"}]}}}`)
	id, err := (Client{}).EnsureSpace("ivm", "sp-old", "Dashboard", "/elsewhere", "sp-new")
	raw, _ := os.ReadFile(log)
	if err == nil || !strings.Contains(err.Error(), "multiple Spaces") || id != "" || strings.Contains(string(raw), "doc.set") {
		t.Fatalf("got %q, err=%v, requests=%s", id, err, raw)
	}
}
