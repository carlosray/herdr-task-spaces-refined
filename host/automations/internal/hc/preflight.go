package hc

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/DnzzL/herdr-automations/internal/hostpath"
)

// rpc uses the core's documented plain newline JSON-RPC transport. It does not
// depend on a running desktop window or read the core's on-disk implementation.
func rpc(result any, method string, params any) error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, hostpath.HCBin(), "connect")
	input, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		input.Close()
		return err
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err = cmd.Start(); err != nil {
		input.Close()
		return err
	}
	fail := func(err error) error { input.Close(); _ = cmd.Process.Kill(); _ = cmd.Wait(); return err }
	request := map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
	if err = json.NewEncoder(input).Encode(request); err != nil {
		return fail(err)
	}
	var response struct {
		ID     int             `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	// App documents are limited to 1 MiB by the API. Bound malformed replies too.
	if err = json.NewDecoder(io.LimitReader(output, 2<<20)).Decode(&response); err != nil {
		return fail(fmt.Errorf("hc %s: invalid response: %w", method, err))
	}
	input.Close()
	if err = cmd.Wait(); err != nil {
		return fmt.Errorf("hc %s: connect failed: %w", method, err)
	}
	if response.ID != 1 {
		return fmt.Errorf("hc %s: mismatched reply", method)
	}
	if response.Error != nil {
		return fmt.Errorf("hc %s: %s", method, response.Error.Message)
	}
	if len(response.Result) == 0 {
		return fmt.Errorf("hc %s: missing result", method)
	}
	return json.Unmarshal(response.Result, result)
}

// EnsureSpace prefers the saved ID, then an exact name on the same core.
// A versioned write lets concurrent runs share a single replacement Space.
func (Client) EnsureSpace(machine, id, name, folder, replacement string) (string, error) {
	doc := map[string]any{"name": "herdr-app"}
	if machine != "" {
		doc["on"] = machine
	}

	var attemptedVersion uint64
	var writeErr error
	for attempt := 0; attempt < 4; attempt++ {
		var layout struct {
			Version *uint64                    `json:"version"`
			Value   map[string]json.RawMessage `json:"value"`
		}
		if err := rpc(&layout, "doc.get", doc); err != nil {
			return "", err
		}
		var spaces []json.RawMessage
		if layout.Version == nil || json.Unmarshal(layout.Value["spaces"], &spaces) != nil || spaces == nil {
			return "", fmt.Errorf("target host has no initialized Space document")
		}

		var named, inFolder []string
		for _, raw := range spaces {
			var space struct {
				ID     string `json:"id"`
				Name   string `json:"name"`
				Folder string `json:"folder"`
			}
			if err := json.Unmarshal(raw, &space); err != nil || space.ID == "" {
				return "", fmt.Errorf("target host returned an invalid Space")
			}
			if space.ID == id || space.ID == replacement {
				return space.ID, nil
			}
			if name != "" && space.Name == name {
				named = append(named, space.ID)
				if space.Folder != "" && filepath.Clean(space.Folder) == filepath.Clean(folder) {
					inFolder = append(inFolder, space.ID)
				}
			}
		}

		if len(named) == 1 {
			return named[0], nil
		}
		if len(inFolder) == 1 {
			return inFolder[0], nil
		}
		if len(named) > 1 {
			return "", fmt.Errorf("multiple Spaces are named %q; choose an exact destination", name)
		}
		if writeErr != nil && *layout.Version == attemptedVersion {
			return "", writeErr
		}
		if !filepath.IsAbs(folder) || name == "" || replacement == "" {
			return "", fmt.Errorf("cannot create a Space without a name and a working directory")
		}
		// After a rejected or lost reply, read again before writing. A concurrent
		// update may have created the named Space already.
		entry, err := json.Marshal(map[string]any{"id": replacement, "name": name, "folder": folder, "tabs": []any{}})
		if err != nil {
			return "", err
		}
		layout.Value["spaces"], err = json.Marshal(append(spaces, entry))
		if err != nil {
			return "", err
		}
		params := map[string]any{"name": doc["name"], "version": *layout.Version, "value": layout.Value}
		if machine != "" {
			params["on"] = machine
		}
		var reply json.RawMessage
		attemptedVersion = *layout.Version
		writeErr = rpc(&reply, "doc.set", params)
		if writeErr == nil {
			return replacement, nil
		}
	}
	return "", fmt.Errorf("could not confirm creation of Space %q: %w", name, writeErr)
}

// AgentLauncherOn resolves the user's installed adapter on the target host.
// Only this fixed script runs in a shell: no job/path/model/prompt is shell text.
func (Client) AgentLauncherOn(machine string) (string, error) {
	script := `p=$HOME/.local/bin/herdr-agent; case "$p" in /*) ;; *) exit 2;; esac; [ -f "$p" ] && [ -x "$p" ] || exit 1; printf '%s\n' "$p"`
	params := map[string]any{"argv": []string{"sh", "-c", script}, "timeout": 10}
	if machine != "" {
		params["on"] = machine
	}
	var response struct {
		Code      *int   `json:"code"`
		Stdout    []byte `json:"stdout"`
		TimedOut  bool   `json:"timed_out"`
		Truncated bool   `json:"truncated"`
	}
	if err := rpc(&response, "machine.exec", params); err != nil {
		return "", err
	}
	if response.Code == nil || *response.Code != 0 || response.TimedOut || response.Truncated {
		return "", fmt.Errorf("the target host has no executable ~/.local/bin/herdr-agent")
	}
	path := strings.TrimSuffix(string(response.Stdout), "\n")
	if !filepath.IsAbs(path) || strings.ContainsAny(path, "\x00\r\n") {
		return "", fmt.Errorf("the target host returned an invalid launcher path")
	}
	return path, nil
}
