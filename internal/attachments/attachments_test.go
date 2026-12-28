package attachments

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/shuymn/chaldea/internal/store"
)

func open(t *testing.T) (library *Library, dir string) {
	t.Helper()
	dataDir := t.TempDir()
	st, err := store.Open(t.Context(), dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := st.Close(); err != nil {
			t.Error(err)
		}
	})
	dir = filepath.Join(dataDir, "attachments")
	return New(dir, st), dir
}

func encoded(t *testing.T, encode func(io.Writer, image.Image) error) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := encode(&b, image.NewPaletted(image.Rect(0, 0, 7, 5), color.Palette{color.Black, color.White})); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func webp(format string, chunk []byte) []byte {
	padded := append(bytes.Clone(chunk), make([]byte, len(chunk)%2)...)
	b := binary.LittleEndian.AppendUint32([]byte("RIFF"), uint32(12+len(padded)))
	b = append(b, "WEBP"+format...)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(chunk)))
	return append(b, padded...)
}

func TestAttachmentsAreIdentifiedByTheirBytes(t *testing.T) {
	library, _ := open(t)
	pngImage := encoded(t, png.Encode)
	lossless := webp("VP8L", binary.LittleEndian.AppendUint32([]byte{0x2f}, 6|4<<14))
	for name, tt := range map[string]struct {
		content  []byte
		mimeType string
	}{
		"png":  {pngImage, "image/png"},
		"jpeg": {encoded(t, func(w io.Writer, m image.Image) error { return jpeg.Encode(w, m, nil) }), "image/jpeg"},
		"gif":  {encoded(t, func(w io.Writer, m image.Image) error { return gif.Encode(w, m, nil) }), "image/gif"},
		"VP8":  {webp("VP8 ", []byte{0, 0, 0, 0x9d, 0x01, 0x2a, 7, 0x40, 5, 0x80}), "image/webp"},
		"VP8L": {lossless, "image/webp"},
		"VP8X": {webp("VP8X", []byte{0, 0, 0, 0, 6, 0, 0, 4, 0, 0}), "image/webp"},
	} {
		t.Run(name, func(t *testing.T) {
			saved, err := library.Save(t.Context(), "../dir/misnamed.txt", tt.content)
			if err != nil {
				t.Fatal(err)
			}
			want := store.Attachment{ID: saved.ID, Name: "misnamed.txt", MimeType: tt.mimeType, Size: int64(len(tt.content)), Width: 7, Height: 5}
			if saved != want {
				t.Errorf("saved = %+v, want %+v", saved, want)
			}
			if err := store.NewPrompt(store.PromptPart{Attachment: &saved}).Validate(); err != nil {
				t.Error(err)
			}
			opened, file, err := library.Open(t.Context(), saved.ID)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			if content, err := io.ReadAll(file); err != nil || !bytes.Equal(content, tt.content) || opened != saved {
				t.Errorf("opened %+v with %d bytes, %v", opened, len(content), err)
			}
		})
	}

	corrupt := bytes.Clone(pngImage)
	corrupt[20] ^= 0xff
	for name, content := range map[string][]byte{
		"empty": {}, "text": []byte("hello"), "svg": []byte("<svg/>"), "truncated png": pngImage[:20], "corrupt png": corrupt,
		"truncated webp": lossless[:len(lossless)-2], "unknown webp": webp("ALPH", make([]byte, 10)),
		"webp delta frame": webp("VP8 ", []byte{1, 0, 0, 0x9d, 0x01, 0x2a, 7, 0, 5, 0}), "empty webp": webp("VP8 ", []byte{0, 0, 0, 0x9d, 0x01, 0x2a, 0, 0, 5, 0}),
	} {
		if _, err := library.Save(t.Context(), name, content); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := library.Save(t.Context(), "large", append(pngImage, make([]byte, MaxBytes)...)); !errors.Is(err, ErrTooLarge) {
		t.Errorf("large: %v", err)
	}
}

func TestAttachmentsAreStoredPrivatelyAndWhole(t *testing.T) {
	library, dir := open(t)
	content := encoded(t, png.Encode)
	saved, err := library.Save(t.Context(), " \n", content)
	if err != nil || saved.Name != "image" {
		t.Fatalf("saved = %+v, %v", saved, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != saved.ID {
		t.Fatalf("entries = %v, %v", entries, err)
	}
	if info, err := entries[0].Info(); err != nil || info.Mode().Perm() != 0o600 || info.Size() != int64(len(content)) {
		t.Errorf("content = %v, %v", info, err)
	}
	if info, err := os.Stat(dir); err != nil || info.Mode().Perm() != 0o700 {
		t.Errorf("directory = %v, %v", info, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "unrecorded"), content, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"missing", "", "../chaldea", "../chaldea.db", saved.ID + ".pending", "unrecorded"} {
		if _, _, err := library.Open(t.Context(), id); !errors.Is(err, store.ErrAttachmentNotFound) {
			t.Errorf("%q: %v", id, err)
		}
	}
	if err := os.Remove(filepath.Join(dir, saved.ID)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := library.Open(t.Context(), saved.ID); !errors.Is(err, store.ErrAttachmentNotFound) {
		t.Errorf("without content: %v", err)
	}
}

type refusingMetadata struct {
	Metadata
	refusal error
}

func (m refusingMetadata) CreateAttachment(context.Context, store.Attachment) error { return m.refusal }

func TestUnrecordedContentIsRemoved(t *testing.T) {
	library, dir := open(t)
	refusal := errors.New("disk is full")
	library.metadata = refusingMetadata{library.metadata, refusal}
	if _, err := library.Save(t.Context(), "one.png", encoded(t, png.Encode)); !errors.Is(err, refusal) {
		t.Errorf("saved with %v", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Errorf("entries = %v, %v", entries, err)
	}
}
