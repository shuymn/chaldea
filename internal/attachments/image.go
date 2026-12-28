package attachments

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
)

var decoders = map[string]func(io.Reader) (image.Config, error){
	"image/png":  png.DecodeConfig,
	"image/jpeg": jpeg.DecodeConfig,
	"image/gif":  gif.DecodeConfig,
	"image/webp": decodeWebPConfig,
}

func identify(content []byte) (mimeType string, config image.Config, err error) {
	mimeType = http.DetectContentType(content)
	decode, supported := decoders[mimeType]
	if !supported {
		return "", image.Config{}, ErrInvalid
	}
	config, err = decode(bytes.NewReader(content))
	if err != nil {
		return "", image.Config{}, fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	if config.Width <= 0 || config.Height <= 0 {
		return "", image.Config{}, fmt.Errorf("%w: the image is empty", ErrInvalid)
	}
	return mimeType, config, nil
}

func decodeWebPConfig(reader io.Reader) (image.Config, error) {
	content, err := io.ReadAll(reader)
	if err != nil {
		return image.Config{}, err
	}
	const header, chunkHeader = 12, 8
	malformed := errors.New("the WebP header is malformed")
	if len(content) < header+chunkHeader || string(content[:4]) != "RIFF" || string(content[8:header]) != "WEBP" {
		return image.Config{}, malformed
	}
	declared := uint64(binary.LittleEndian.Uint32(content[4:])) + 8
	size := uint64(binary.LittleEndian.Uint32(content[header+4:]))
	if declared > uint64(len(content)) || header+chunkHeader+size > declared {
		return image.Config{}, malformed
	}
	chunk := content[header+chunkHeader:][:size]
	switch format := string(content[header:][:4]); {
	case format == "VP8 " && size >= 10 && chunk[0]&1 == 0 && bytes.Equal(chunk[3:6], []byte{0x9d, 0x01, 0x2a}):
		return image.Config{
			Width:  int(binary.LittleEndian.Uint16(chunk[6:]) & 0x3fff),
			Height: int(binary.LittleEndian.Uint16(chunk[8:]) & 0x3fff),
		}, nil
	case format == "VP8L" && size >= 5 && chunk[0] == 0x2f && chunk[4]>>5 == 0:
		packed := binary.LittleEndian.Uint32(chunk[1:])
		return image.Config{Width: int(packed&0x3fff) + 1, Height: int(packed>>14&0x3fff) + 1}, nil
	case format == "VP8X" && size >= 10:
		uint24 := func(b []byte) int { return int(b[0]) | int(b[1])<<8 | int(b[2])<<16 }
		return image.Config{Width: uint24(chunk[4:]) + 1, Height: uint24(chunk[7:]) + 1}, nil
	default:
		return image.Config{}, malformed
	}
}
