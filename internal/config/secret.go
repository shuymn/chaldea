package config

import (
	"bufio"
	"cmp"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"filippo.io/age"
	"filippo.io/age/armor"
)

const (
	ageKeyFileVariable = "CHALDEA_AGE_KEY_FILE"
	defaultAgeKeyFile  = "~/.config/age/key.txt"

	armorHeader    = armor.Header
	maxSecretBytes = 16 << 10
)

type ageSecret struct {
	label string
	field string

	file    *string
	inline  *string
	keyFile *string
}

func (s ageSecret) configured() bool { return *s.file != "" || *s.inline != "" }

func (s ageSecret) resolve(configDir string) (err error) {
	switch {
	case *s.file != "" && *s.inline != "":
		return fmt.Errorf("%[1]sFile and %[1]s are mutually exclusive", s.field)
	case *s.inline != "" && !strings.HasPrefix(strings.TrimSpace(*s.inline), armorHeader):
		return fmt.Errorf("%s must be an ASCII-armored age file", s.field)
	}
	if *s.file != "" {
		if *s.file, err = resolvePath(configDir, *s.file); err != nil {
			return err
		}
	}
	keyFile := cmp.Or(*s.keyFile, os.Getenv(ageKeyFileVariable), defaultAgeKeyFile)
	*s.keyFile, err = resolvePath(configDir, keyFile)
	return err
}

func (s ageSecret) decrypt() (string, error) {
	keys, err := os.Open(*s.keyFile)
	if err != nil {
		return "", fmt.Errorf("open the age key file: %w", err)
	}
	defer keys.Close()
	identities, err := age.ParseIdentities(keys)
	if err != nil {
		return "", fmt.Errorf("read the age key file: %w", err)
	}
	encrypted, err := s.open()
	if err != nil {
		return "", err
	}
	defer encrypted.Close()

	content := bufio.NewReader(encrypted)
	source := io.Reader(content)
	if start, err := content.Peek(len(armorHeader)); err == nil && string(start) == armorHeader {
		source = armor.NewReader(content)
	}
	decrypted, err := age.Decrypt(source, identities...)
	if err != nil {
		return "", fmt.Errorf("decrypt the %s: %w", s.label, err)
	}
	plain, err := io.ReadAll(io.LimitReader(decrypted, maxSecretBytes+1))
	if err != nil {
		return "", fmt.Errorf("decrypt the %s: %w", s.label, err)
	}
	if len(plain) > maxSecretBytes {
		return "", fmt.Errorf("the %s is too long", s.label)
	}
	secret := strings.TrimRight(string(plain), "\r\n")
	if secret == "" {
		return "", errors.New("the " + s.label + " is empty")
	}
	return secret, nil
}

func (s ageSecret) open() (io.ReadCloser, error) {
	if *s.inline != "" {
		return io.NopCloser(strings.NewReader(strings.TrimSpace(*s.inline))), nil
	}
	file, err := os.Open(*s.file)
	if err != nil {
		return nil, fmt.Errorf("open the encrypted %s: %w", s.label, err)
	}
	return file, nil
}
