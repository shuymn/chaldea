package internal

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

const modulePath = "github.com/shuymn/chaldea/"

type source struct {
	path string
	file *ast.File
}

func (s source) test() bool { return strings.HasSuffix(s.path, "_test.go") }

func (s source) in(packages ...string) bool {
	return slices.Contains(packages, filepath.ToSlash(filepath.Dir(s.path)))
}

func (s source) imports() []string {
	var paths []string
	for _, spec := range s.file.Imports {
		path, err := strconv.Unquote(spec.Path.Value)
		if err == nil {
			paths = append(paths, path)
		}
	}
	return paths
}

func (s source) selectors(visit func(owner, name string)) {
	ast.Inspect(s.file, func(node ast.Node) bool {
		if selector, ok := node.(*ast.SelectorExpr); ok {
			owner, _ := selector.X.(*ast.Ident)
			if owner == nil {
				owner = ast.NewIdent("")
			}
			visit(owner.Name, selector.Sel.Name)
		}
		return true
	})
}

func sources(t *testing.T) []source {
	t.Helper()
	root := ".."
	var found []source
	if err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() && (entry.Name() == "node_modules" || entry.Name() == ".git") {
			return filepath.SkipDir
		}
		if entry.IsDir() || filepath.Ext(path) != ".go" {
			return nil
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(root, path)
		found = append(found, source{path: relative, file: file})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if len(found) == 0 {
		t.Fatal("no sources were found")
	}
	return found
}

func TestPackagesDependInOneDirection(t *testing.T) {
	outer := []string{"internal/acp", "internal/server", "internal/hostrunner", "internal/mcp", "internal/attachments", "internal/tunnel", "web"}
	forbidden := map[string][]string{
		"internal/pty":         outer,
		"internal/store":       outer,
		"internal/auth":        outer,
		"internal/config":      outer,
		"internal/attachments": {"internal/acp", "internal/server", "internal/hostrunner", "internal/pty", "internal/mcp", "internal/auth", "internal/config", "internal/tunnel", "web"},
		"internal/hostrunner":  {"internal/acp", "internal/server", "internal/pty", "internal/mcp", "internal/attachments", "internal/tunnel", "web"},
		"internal/acp":         {"internal/server", "internal/pty", "internal/mcp", "internal/tunnel", "web"},
		"internal/mcp":         {"internal/server", "internal/hostrunner", "internal/pty", "internal/attachments", "internal/tunnel", "web"},
		"internal/tunnel":      {"internal/acp", "internal/server", "internal/hostrunner", "internal/pty", "internal/mcp", "internal/attachments", "internal/store", "internal/auth", "internal/config", "web"},
	}
	checked := map[string]bool{}
	for _, s := range sources(t) {
		directory := filepath.ToSlash(filepath.Dir(s.path))
		if s.test() || forbidden[directory] == nil {
			continue
		}
		checked[directory] = true
		for _, path := range s.imports() {
			dependency := strings.TrimPrefix(path, modulePath)
			for _, target := range forbidden[directory] {
				if path != dependency && (dependency == target || strings.HasPrefix(dependency, target+"/")) {
					t.Errorf("%s imports %s", s.path, path)
				}
			}
		}
	}
	if len(checked) != len(forbidden) {
		t.Errorf("checked = %v", checked)
	}
}

func TestResponsibilitiesStayWithTheirOwners(t *testing.T) {
	for _, s := range sources(t) {
		if slices.Contains(s.imports(), "C") {
			t.Errorf("%s uses cgo", s.path)
		}
		if s.test() {
			continue
		}
		s.selectors(func(owner, name string) {
			switch {
			case owner == "exec" && (name == "Command" || name == "CommandContext") && !s.in("internal/hostrunner"):
				t.Errorf("%s starts a process with exec.%s", s.path, name)
			case s.in("internal/acp") && slices.Contains([]string{"SaveDraft", "DeleteDraft", "Draft", "SavePreference"}, name):
				t.Errorf("%s touches interface state with %s", s.path, name)
			case owner == "unix" && name == "Flock" && !s.in("internal/store"):
				t.Errorf("%s locks a file", s.path)
			case owner == "subtle" && name == "ConstantTimeCompare" && !s.in("internal/auth", "internal/mcp"):
				t.Errorf("%s compares credentials", s.path)
			case s.in("internal/pty") && slices.Contains([]string{"IoctlGetTermios", "IoctlSetTermios", "TIOCFLUSH", "TCFLSH"}, name):
				t.Errorf("%s emulates the line discipline with %s", s.path, name)
			}
		})
	}
}

func TestAgentDataIsReachedOnlyThroughTheProtocol(t *testing.T) {
	for _, s := range sources(t) {
		if s.test() {
			continue
		}
		ast.Inspect(s.file, func(node ast.Node) bool {
			literal, ok := node.(*ast.BasicLit)
			if !ok || literal.Kind != token.STRING {
				return true
			}
			for _, directory := range []string{".gemini", ".claude", ".codex"} {
				if strings.Contains(literal.Value, directory) {
					t.Errorf("%s names the agent directory %s", s.path, directory)
				}
			}
			return true
		})
	}
}

func TestQuoteReferencesAreWrittenInOnePlace(t *testing.T) {
	var owners []string
	for _, s := range sources(t) {
		if s.test() {
			continue
		}
		ast.Inspect(s.file, func(node ast.Node) bool {
			if literal, ok := node.(*ast.BasicLit); ok && literal.Kind == token.STRING && strings.Contains(literal.Value, "[Quote") {
				owners = append(owners, filepath.ToSlash(s.path))
			}
			return true
		})
	}
	if !slices.Equal(owners, []string{"internal/store/prompt.go"}) {
		t.Errorf("owners = %v", owners)
	}
}
