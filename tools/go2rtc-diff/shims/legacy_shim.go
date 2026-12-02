package legacy

// Test-only exports for differential testing.

func DecodePayloadT(model string, codec byte, payload, key []byte) ([]byte, error) {
	return decodePayload(model, codec, payload, key)
}
