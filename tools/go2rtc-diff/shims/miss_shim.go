package miss

// Test-only exports for differential testing.

func NewClientT(conn Conn, key []byte, model, subdid string) *Client {
	return &Client{Conn: conn, key: key, model: model, subdid: subdid}
}
