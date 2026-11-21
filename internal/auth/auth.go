// Package auth checks the single user's password and creates device tokens.
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

var (
	ErrInvalid     = errors.New("invalid username or password")
	ErrRateLimited = errors.New("too many failed logins, try again in a minute")
)

// MaxFailures is the number of failed logins per IP and minute.
const MaxFailures = 5

// Auth verifies the credentials of the single user.
type Auth struct {
	username     string
	passwordHash []byte
	now          func() time.Time

	mu       sync.Mutex
	failures map[string][]time.Time // by IP
}

// New creates Auth for one user.
func New(username, passwordHash string) *Auth {
	return &Auth{username: username, passwordHash: []byte(passwordHash), now: time.Now, failures: map[string][]time.Time{}}
}

// HashPassword returns a bcrypt hash of the password.
func HashPassword(password string) (string, error) {
	h, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	return string(h), err
}

// Check verifies the credentials; failures are rate limited per IP.
func (a *Auth) Check(ip, username, password string) error {
	a.mu.Lock()
	now := a.now()
	limited := len(a.recentLocked(ip, now)) >= MaxFailures
	a.mu.Unlock()
	if limited {
		return ErrRateLimited
	}

	userOK := subtle.ConstantTimeCompare([]byte(username), []byte(a.username)) == 1
	passOK := bcrypt.CompareHashAndPassword(a.passwordHash, []byte(password)) == nil
	if userOK && passOK {
		return nil
	}
	a.mu.Lock()
	for other := range a.failures {
		a.recentLocked(other, now) // forget the IPs without a failure in the last minute
	}
	a.failures[ip] = append(a.failures[ip], now)
	a.mu.Unlock()
	return ErrInvalid
}

// recentLocked keeps only the failures of the last minute of an IP and returns them.
func (a *Auth) recentLocked(ip string, now time.Time) []time.Time {
	recent := a.failures[ip][:0]
	for _, t := range a.failures[ip] {
		if now.Sub(t) < time.Minute {
			recent = append(recent, t)
		}
	}
	if len(recent) == 0 {
		delete(a.failures, ip)
		return nil
	}
	a.failures[ip] = recent
	return recent
}

// NewToken returns a random device token and its hash (only the hash is stored).
func NewToken() (token, hash string) {
	b := make([]byte, 32)
	rand.Read(b)
	token = hex.EncodeToString(b)
	return token, HashToken(token)
}

// HashToken returns the stored form of a token.
func HashToken(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}
