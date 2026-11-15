// Command bookmarks synchronizes browser tabs and saved groups of pages between devices.
//
//	bookmarks [-config config.json]   start the server
//	bookmarks hash-password           read a password from stdin and print its hash
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/forrest79/bookmarks/internal/archive"
	"github.com/forrest79/bookmarks/internal/auth"
	"github.com/forrest79/bookmarks/internal/capture"
	"github.com/forrest79/bookmarks/internal/config"
	"github.com/forrest79/bookmarks/internal/fetch"
	"github.com/forrest79/bookmarks/internal/server"
	"github.com/forrest79/bookmarks/internal/store"
	"github.com/forrest79/bookmarks/web"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "bookmarks:", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, stdin io.Reader, stdout io.Writer) error {
	if len(args) > 0 && args[0] == "hash-password" {
		return hashPassword(stdin, stdout)
	}
	flags := flag.NewFlagSet("bookmarks", flag.ContinueOnError)
	configPath := flags.String("config", "config.json", "path to the configuration file")
	if err := flags.Parse(args); err != nil {
		return err
	}
	cfg, err := config.Load(*configPath)
	if err != nil {
		return err
	}
	return serve(ctx, cfg)
}

func hashPassword(stdin io.Reader, stdout io.Writer) error {
	line, err := bufio.NewReader(stdin).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	password := strings.TrimRight(line, "\r\n")
	if password == "" {
		return errors.New("empty password (usage: read -rs P && echo \"$P\" | bookmarks hash-password)")
	}
	hash, err := auth.HashPassword(password)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(stdout, hash)
	return err
}

func serve(ctx context.Context, cfg config.Config) error {
	st, err := store.Open(cfg.DataDir, time.Duration(cfg.RetentionDays)*24*time.Hour)
	if err != nil {
		return err
	}
	handler := server.New(st, auth.New(cfg.Username, cfg.PasswordHash), web.Static)
	handler.Title = cfg.Title
	handler.MaxSnapshot = cfg.MaxSnapshotMB << 20
	handler.SecureCookie = !cfg.InsecureCookie
	handler.Done = ctx
	handler.Fetch = fetch.NewClient(cfg.AllowPrivateNetworks, 30*time.Second)

	if cfg.Postgres != "" {
		arc, err := archive.Open(cfg.Postgres)
		if err != nil {
			return err
		}
		defer arc.Close()
		if err := st.EnableJournal(); err != nil {
			return err
		}
		handler.History = arc
		go arc.Run(ctx, st)
	}

	if cfg.ServerSnapshots {
		client := fetch.NewClient(cfg.AllowPrivateNetworks, capture.Timeout)
		worker := &capture.Worker{Store: st, Page: func(ctx context.Context, url string) ([]byte, error) {
			return fetch.Page(ctx, client, url, handler.MaxSnapshot)
		}}
		go worker.Run(ctx)
	}

	ln, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return err
	}
	srv := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		srv.Shutdown(shutdown)
	}()

	log.Printf("bookmarks: data in %s, listening on http://%s", cfg.DataDir, ln.Addr())
	if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
