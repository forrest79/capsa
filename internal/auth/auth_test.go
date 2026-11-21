package auth

import (
	"testing"
	"time"
)

func TestCheck(t *testing.T) {
	hash, err := HashPassword("secret")
	if err != nil {
		t.Fatal(err)
	}
	a := New("jakub", hash)
	if err := a.Check("1.1.1.1", "jakub", "secret"); err != nil {
		t.Errorf("valid login: %v", err)
	}
	if err := a.Check("1.1.1.1", "jakub", "wrong"); err != ErrInvalid {
		t.Errorf("wrong password: %v", err)
	}
	if err := a.Check("1.1.1.1", "other", "secret"); err != ErrInvalid {
		t.Errorf("wrong user: %v", err)
	}
}

func TestRateLimit(t *testing.T) {
	hash, _ := HashPassword("secret")
	a := New("jakub", hash)
	now := time.Unix(1000, 0)
	a.now = func() time.Time { return now }
	for range MaxFailures {
		a.Check("ip", "jakub", "wrong")
	}
	if err := a.Check("ip", "jakub", "secret"); err != ErrRateLimited {
		t.Errorf("after failures: %v", err)
	}
	if err := a.Check("other-ip", "jakub", "secret"); err != nil {
		t.Errorf("other IP: %v", err)
	}
	now = now.Add(61 * time.Second)
	if err := a.Check("ip", "jakub", "secret"); err != nil {
		t.Errorf("after a minute: %v", err)
	}
	if len(a.failures) != 0 {
		t.Errorf("expired failures kept: %v", a.failures)
	}
	a.Check("ip", "jakub", "wrong")
	now = now.Add(61 * time.Second)
	a.Check("ip2", "jakub", "wrong")
	if len(a.failures) != 1 || len(a.failures["ip2"]) != 1 {
		t.Errorf("failures of other IPs not swept: %v", a.failures)
	}
}

func TestToken(t *testing.T) {
	t1, h1 := NewToken()
	t2, _ := NewToken()
	if len(t1) != 64 || t1 == t2 || h1 != HashToken(t1) || h1 == t1 {
		t.Errorf("tokens %q %q hash %q", t1, t2, h1)
	}
}
