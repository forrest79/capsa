package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

// The journal (journal.jsonl) records every committed revision, one JSON line each, for the history archive:
// the archiver copies the lines elsewhere and trims them. It is written only when enabled.

// JournalEntry is one line of the journal: the records changed in a revision (all records for the first line).
type JournalEntry struct {
	Changes
	At int64 `json:"at"` // unix ms
}

func (s *Store) journalPath() string { return filepath.Join(s.dir, "journal.jsonl") }

// EnableJournal starts recording changes. The first time (or after the journal was disabled), the whole
// current state is written, so the archive starts complete.
func (s *Store) EnableJournal() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.journal && s.journalStarted {
		return nil
	}
	s.journal = true
	if err := s.endJournalLineLocked(); err != nil {
		return err
	}
	if !s.journalStarted {
		all := s.changesLocked(-1)
		all.Reset = true
		if err := s.appendJournalLocked(JournalEntry{Changes: all, At: s.nowMs()}); err != nil {
			return err
		}
		s.journalStarted = true
	}
	return s.saveLocked()
}

// journalLocked appends the records of revision rev; called before the state is saved.
func (s *Store) journalLocked(rev int64) error {
	if !s.journal {
		return nil
	}
	c := s.changesLocked(rev - 1)
	return s.appendJournalLocked(JournalEntry{Changes: c, At: s.nowMs()})
}

func (s *Store) appendJournalLocked(e JournalEntry) error {
	b, err := json.Marshal(e)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(s.journalPath(), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(b, '\n')); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// ReadJournal returns the journal entries not trimmed yet, oldest first, and the number of lines they took
// (pass it to TrimJournal). A line broken by a crash during an append is skipped.
func (s *Store) ReadJournal() ([]JournalEntry, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := os.ReadFile(s.journalPath())
	if errors.Is(err, fs.ErrNotExist) {
		return nil, 0, nil
	}
	if err != nil {
		return nil, 0, err
	}
	var out []JournalEntry
	lines := bytes.Split(b, []byte{'\n'})
	lines = lines[:len(lines)-1] // complete lines end with a newline
	for _, line := range lines {
		var e JournalEntry
		if err := json.Unmarshal(line, &e); err == nil {
			out = append(out, e)
		}
	}
	return out, len(lines), nil
}

// TrimJournal removes the first n lines (they were archived).
func (s *Store) TrimJournal(n int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := os.ReadFile(s.journalPath())
	if err != nil {
		return err
	}
	for range n {
		i := bytes.IndexByte(b, '\n')
		if i < 0 {
			b = nil
			break
		}
		b = b[i+1:]
	}
	if len(b) == 0 {
		return os.Remove(s.journalPath())
	}
	return writeAtomic(s.journalPath(), b)
}

// endJournalLineLocked terminates a line cut by a crash, so the next entry starts on its own line.
func (s *Store) endJournalLineLocked() error {
	b, err := os.ReadFile(s.journalPath())
	if errors.Is(err, fs.ErrNotExist) || err == nil && (len(b) == 0 || b[len(b)-1] == '\n') {
		return nil
	}
	if err != nil {
		return err
	}
	f, err := os.OpenFile(s.journalPath(), os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write([]byte{'\n'})
	return errors.Join(err, f.Close())
}
