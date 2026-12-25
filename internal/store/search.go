package store

import (
	"context"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	trigramRunes     = 3
	sessionTextMatch = `(s.title LIKE ? ESCAPE '\' OR s.host LIKE ? ESCAPE '\' OR s.cwd LIKE ? ESCAPE '\' OR s.target LIKE ? ESCAPE '\')`
	eventIndexMatch  = `s.id IN (SELECT session_id FROM events WHERE seq IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?))`
	eventScanMatch   = `s.id IN (SELECT session_id FROM events WHERE search_text LIKE ? ESCAPE '\')`
)

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

func (s *Store) Search(ctx context.Context, query string) ([]string, error) {
	ids := []string{}
	terms := strings.FieldsFunc(query, func(r rune) bool { return r == 0 || unicode.IsSpace(r) })
	if len(terms) == 0 {
		return ids, nil
	}

	var conditions []string
	var args []any
	for _, term := range terms {
		pattern := "%" + likeEscaper.Replace(term) + "%"
		if utf8.RuneCountInString(term) >= trigramRunes {
			conditions = append(conditions, "("+eventIndexMatch+" OR "+sessionTextMatch+")")
			args = append(args, `"`+strings.ReplaceAll(term, `"`, `""`)+`"`)
		} else {
			conditions = append(conditions, "("+eventScanMatch+" OR "+sessionTextMatch+")")
			args = append(args, pattern)
		}
		args = append(args, pattern, pattern, pattern, pattern)
	}

	rows, err := s.reader.QueryContext(ctx,
		`SELECT s.id FROM sessions s WHERE `+strings.Join(conditions, " AND ")+` ORDER BY s.updated_at DESC, s.id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
