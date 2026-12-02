// go2rtc-diff runs go2rtc's original Xiaomi/TUTK code on JSON requests read
// line by line from stdin and writes one JSON response line per request.
package main

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/tutk"
	xcrypto "github.com/AlexxIT/go2rtc/pkg/xiaomi/crypto"
	"github.com/AlexxIT/go2rtc/pkg/xiaomi/legacy"
	"github.com/AlexxIT/go2rtc/pkg/xiaomi/miss"
	"github.com/AlexxIT/go2rtc/pkg/xiaomi/miss/cs2"
)

type Req struct {
	Op string `json:"op"`

	// datachannel
	PushSize int   `json:"pushSize"`
	PopSize  int   `json:"popSize"`
	TCP      bool  `json:"tcp"`
	Packets  []Pkt `json:"packets"`

	// session
	Ver  int    `json:"ver"`
	Sid  string `json:"sid"`
	Msgs []Msg  `json:"msgs"`

	// decode / miss
	Data    string `json:"data"`
	Key     string `json:"key"`
	Model   string `json:"model"`
	Codec   int    `json:"codec"`
	Hdr     string `json:"hdr"`
	Channel string `json:"channel"`
	Quality string `json:"quality"`
	Audio   string `json:"audio"`
	Subdid  string `json:"subdid"`

	// live
	URL   string `json:"url"`
	Count int    `json:"count"`
}

type Pkt struct {
	Seq  uint16 `json:"seq"`
	Data string `json:"data"`
}

type Msg struct {
	Ch  byte   `json:"ch"`
	Cmd string `json:"cmd"`
}

func unhex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func hexs(bs [][]byte) []string {
	out := make([]string, 0, len(bs))
	for _, b := range bs {
		out = append(out, hex.EncodeToString(b))
	}
	return out
}

// captureConn is a net.Conn that records writes.
type captureConn struct{ writes [][]byte }

func (c *captureConn) Read([]byte) (int, error)         { return 0, fmt.Errorf("no read") }
func (c *captureConn) Write(b []byte) (int, error)      { c.writes = append(c.writes, append([]byte{}, b...)); return len(b), nil }
func (c *captureConn) Close() error                     { return nil }
func (c *captureConn) LocalAddr() net.Addr              { return &net.UDPAddr{} }
func (c *captureConn) RemoteAddr() net.Addr             { return &net.UDPAddr{} }
func (c *captureConn) SetDeadline(time.Time) error      { return nil }
func (c *captureConn) SetReadDeadline(time.Time) error  { return nil }
func (c *captureConn) SetWriteDeadline(time.Time) error { return nil }

// missConn is a miss.Conn that records commands and returns one packet.
type missConn struct {
	cmds     [][2][]byte
	hdr, pay []byte
}

func (c *missConn) Protocol() string                        { return "fake" }
func (c *missConn) Version() string                         { return "fake" }
func (c *missConn) ReadCommand() (uint32, []byte, error)    { return 0, nil, fmt.Errorf("no") }
func (c *missConn) WriteCommand(cmd uint32, d []byte) error { c.cmds = append(c.cmds, [2][]byte{{byte(cmd >> 8), byte(cmd)}, d}); return nil }
func (c *missConn) ReadPacket() ([]byte, []byte, error)     { return c.hdr, c.pay, nil }
func (c *missConn) WritePacket(h, p []byte) error           { return nil }
func (c *missConn) RemoteAddr() net.Addr                    { return &net.UDPAddr{} }
func (c *missConn) SetDeadline(time.Time) error             { return nil }
func (c *missConn) Close() error                            { return nil }

func handle(r *Req) (res any, err error) {
	defer func() {
		if p := recover(); p != nil {
			res = map[string]any{"panic": fmt.Sprint(p)}
			err = nil
		}
	}()

	switch r.Op {
	case "datachannel":
		ch := cs2.NewDataChannelT(r.PushSize, r.PopSize)
		var results []int
		for _, p := range r.Packets {
			if r.TCP {
				_ = ch.Push(unhex(p.Data))
			} else {
				n, _ := ch.PushSeq(p.Seq, unhex(p.Data))
				results = append(results, n)
			}
		}
		return map[string]any{"results": results, "pops": hexs(ch.Drain())}, nil

	case "marshalcmd":
		return map[string]any{"out": hex.EncodeToString(cs2.MarshalCmdT(0, uint16(r.Codec), 0x100, unhex(r.Data)))}, nil

	case "session":
		conn := &captureConn{}
		sid := unhex(r.Sid)
		var results []int
		var s16 *tutk.Session16
		var read func(ch byte, b []byte) int
		if r.Ver >= 25 {
			s := tutk.NewSession25(conn, sid)
			s16, read = s.Session16, s.SessionRead
		} else {
			s := tutk.NewSession16(conn, sid)
			s16, read = s, s.SessionRead
		}
		for _, m := range r.Msgs {
			results = append(results, read(m.Ch, unhex(m.Cmd)))
		}
		cmds, pkts := s16.DrainT()
		var pk [][2]string
		for _, p := range pkts {
			pk = append(pk, [2]string{hex.EncodeToString(p[0]), hex.EncodeToString(p[1])})
		}
		return map[string]any{"results": results, "cmds": hexs(cmds), "pkts": pk, "writes": hexs(conn.writes)}, nil

	case "decodevideo":
		out, err := legacy.DecodeVideo(unhex(r.Data), unhex(r.Key))
		if err != nil {
			return map[string]any{"err": err.Error()}, nil
		}
		if out == nil {
			return map[string]any{"out": nil}, nil
		}
		return map[string]any{"out": hex.EncodeToString(out)}, nil

	case "decodepayload":
		out, err := legacy.DecodePayloadT(r.Model, byte(r.Codec), unhex(r.Data), unhex(r.Key))
		if err != nil {
			return map[string]any{"err": err.Error()}, nil
		}
		if out == nil {
			return map[string]any{"out": nil}, nil
		}
		return map[string]any{"out": hex.EncodeToString(out)}, nil

	case "missread":
		c := miss.NewClientT(&missConn{hdr: unhex(r.Hdr), pay: unhex(r.Data)}, unhex(r.Key), r.Model, "")
		pkt, err := c.ReadPacket()
		if err != nil {
			return map[string]any{"err": err.Error()}, nil
		}
		return map[string]any{
			"codec": pkt.CodecID, "seq": pkt.Sequence, "flags": pkt.Flags,
			"ts": pkt.Timestamp, "payload": hex.EncodeToString(pkt.Payload), "rate": pkt.SampleRate(),
		}, nil

	case "missstart", "missstop":
		conn := &missConn{}
		key := unhex(r.Key)
		c := miss.NewClientT(conn, key, r.Model, r.Subdid)
		if r.Op == "missstart" {
			err = c.StartMedia(r.Channel, r.Quality, r.Audio)
		} else {
			err = c.StopMedia()
		}
		if err != nil {
			return map[string]any{"err": err.Error()}, nil
		}
		var out []string
		for _, cmd := range conn.cmds {
			plain, _ := xcrypto.Decode(cmd[1], key)
			out = append(out, hex.EncodeToString(cmd[0])+":"+hex.EncodeToString(plain))
		}
		return map[string]any{"cmds": out, "speaker": c.SpeakerCodec()}, nil

	case "transcode":
		return map[string]any{
			"enc": hex.EncodeToString(tutk.TransCodePartial(nil, unhex(r.Data))),
			"dec": hex.EncodeToString(tutk.ReverseTransCodePartial(nil, unhex(r.Data))),
		}, nil

	case "live":
		// go2rtc's own miss client against a (fake) camera.
		client, err := miss.NewClient(r.URL)
		if err != nil {
			return map[string]any{"err": err.Error()}, nil
		}
		defer client.Close()
		if err = client.StartMedia(r.Channel, r.Quality, r.Audio); err != nil {
			return map[string]any{"err": err.Error()}, nil
		}
		var pkts []map[string]any
		for i := 0; i < r.Count; i++ {
			_ = client.SetDeadline(time.Now().Add(5 * time.Second))
			pkt, err := client.ReadPacket()
			if err != nil {
				return map[string]any{"err": err.Error(), "pkts": pkts}, nil
			}
			pkts = append(pkts, map[string]any{
				"codec": pkt.CodecID, "seq": pkt.Sequence, "flags": pkt.Flags,
				"ts": pkt.Timestamp, "payload": hex.EncodeToString(pkt.Payload),
			})
		}
		_ = client.StopMedia()
		return map[string]any{"protocol": client.Protocol(), "pkts": pkts}, nil
	}
	return nil, fmt.Errorf("unknown op %q", r.Op)
}

func main() {
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 64<<20), 64<<20)
	enc := json.NewEncoder(os.Stdout)
	for sc.Scan() {
		var r Req
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			_ = enc.Encode(map[string]any{"error": err.Error()})
			continue
		}
		res, err := handle(&r)
		if err != nil {
			_ = enc.Encode(map[string]any{"error": err.Error()})
			continue
		}
		_ = enc.Encode(res)
	}
}
