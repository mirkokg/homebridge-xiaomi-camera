package cs2

// Test-only exports for differential testing.

type DataChannelT = dataChannel

func NewDataChannelT(pushSize, popSize int) *dataChannel { return newDataChannel(pushSize, popSize) }

func (c *dataChannel) Drain() (out [][]byte) {
	for {
		select {
		case b := <-c.popBuf:
			out = append(out, b)
		default:
			return
		}
	}
}

func MarshalCmdT(channel byte, seq uint16, cmd uint32, payload []byte) []byte {
	return marshalCmd(channel, seq, cmd, payload)
}
