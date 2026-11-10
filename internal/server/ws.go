package server

import (
	"net/http"
	"time"

	"golang.org/x/net/websocket"
)

type wsConn struct{ *websocket.Conn }

func (c *wsConn) ReadJSON(v any) error { return websocket.JSON.Receive(c.Conn, v) }

func (c *wsConn) ReadMessage() error {
	var msg string
	return websocket.Message.Receive(c.Conn, &msg)
}

func (c *wsConn) WriteJSON(v any) error {
	c.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return websocket.JSON.Send(c.Conn, v)
}

// wsServer accepts WebSocket connections from any origin (the extension's origin is chrome-extension://…);
// authentication is done by the handler.
func wsServer(h func(*wsConn)) http.Handler {
	return websocket.Server{
		Handshake: func(*websocket.Config, *http.Request) error { return nil },
		Handler: func(c *websocket.Conn) {
			defer c.Close()
			h(&wsConn{c})
		},
	}
}
