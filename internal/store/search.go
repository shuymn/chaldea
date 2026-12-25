package store

import (
	"context"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	trigramRunes     = 3
	excerptRunes     = 80
	sessionTextMatch = `(s.title LIKE ? ESCAPE '\' OR s.host LIKE ? ESCAPE '\' OR s.cwd LIKE ? ESCAPE '\' OR s.target LIKE ? ESCAPE '\')`
	indexedMatch     = `seq IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)`
	scannedMatch     = `search_text LIKE ? ESCAPE '\'`
)

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

type EventMatch struct {
	Seq       int64  `json:"seq"`
	TurnID    string `json:"turnId"`
	Kind      Kind   `json:"kind"`
	Excerpt   string `json:"excerpt"`
	CreatedAt string `json:"createdAt"`
}

func searchTerms(query string) []string {
	return strings.FieldsFunc(query, func(r rune) bool { return r == 0 || unicode.IsSpace(r) })
}

func likePattern(term string) string { return "%" + likeEscaper.Replace(term) + "%" }

func eventMatch(term string) (condition string, arg string) {
	if utf8.RuneCountInString(term) >= trigramRunes {
		return indexedMatch, `"` + strings.ReplaceAll(term, `"`, `""`) + `"`
	}
	return scannedMatch, likePattern(term)
}

func (s *Store) SearchEvents(ctx context.Context, sessionID, query string, limit int) ([]EventMatch, error) {
	matches := []EventMatch{}
	terms := searchTerms(query)
	if len(terms) == 0 {
		return matches, nil
	}
	conditions := []string{"session_id = ?"}
	args := []any{sessionID}
	for _, term := range terms {
		condition, arg := eventMatch(term)
		conditions = append(conditions, condition)
		args = append(args, arg)
	}
	events, err := listEvents(ctx, s.reader, `SELECT `+eventColumns+` FROM events WHERE `+
		strings.Join(conditions, " AND ")+` ORDER BY seq DESC LIMIT ?`, append(args, limit)...)
	for _, event := range events {
		matches = append(matches, EventMatch{
			Seq: event.Seq, TurnID: event.TurnID, Kind: event.Kind,
			Excerpt: excerpt(event.SearchText, terms[0]), CreatedAt: event.CreatedAt,
		})
	}
	return matches, err
}

func excerpt(text, term string) string {
	runes := []rune(text)
	lowered := []rune(strings.Map(unicode.ToLower, text))
	wanted := []rune(strings.Map(unicode.ToLower, term))
	at := 0
	for i := 0; i+len(wanted) <= len(lowered); i++ {
		if slices.Equal(lowered[i:i+len(wanted)], wanted) {
			at = i
			break
		}
	}
	start, end := max(0, at-excerptRunes), min(len(runes), at+len(wanted)+excerptRunes)
	shown := strings.Join(strings.Fields(string(runes[start:end])), " ")
	if start > 0 {
		shown = "…" + shown
	}
	if end < len(runes) {
		shown += "…"
	}
	return shown
}

func (s *Store) Search(ctx context.Context, query string) ([]string, error) {
	ids := []string{}
	terms := searchTerms(query)
	if len(terms) == 0 {
		return ids, nil
	}

	var conditions []string
	var args []any
	for _, term := range terms {
		condition, arg := eventMatch(term)
		pattern := likePattern(term)
		conditions = append(conditions, "(s.id IN (SELECT session_id FROM events WHERE "+condition+") OR "+sessionTextMatch+")")
		args = append(args, arg, pattern, pattern, pattern, pattern)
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
