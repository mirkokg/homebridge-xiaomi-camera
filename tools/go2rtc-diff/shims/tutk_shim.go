package tutk

// Test-only exports for differential testing.

func (s *Session16) DrainT() (cmds [][]byte, pkts [][2][]byte) {
	for {
		select {
		case b := <-s.rawCmd:
			cmds = append(cmds, b)
			continue
		default:
		}
		break
	}
	for {
		select {
		case p := <-s.rawPkt:
			pkts = append(pkts, p)
			continue
		default:
		}
		return
	}
}
