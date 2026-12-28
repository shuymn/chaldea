package config

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"filippo.io/age"
	"filippo.io/age/armor"
)

const (
	armorHeader    = armor.Header
	maxSecretBytes = 16 << 10
)

func (a Access) ClientSecret() (string, error) {
	keys, err := os.Open(a.AgeKeyFile)
	if err != nil {
		return "", fmt.Errorf("open the age key file: %w", err)
	}
	defer keys.Close()
	identities, err := age.ParseIdentities(keys)
	if err != nil {
		return "", fmt.Errorf("read the age key file: %w", err)
	}
	encrypted, err := a.encryptedSecret()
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
		return "", fmt.Errorf("decrypt the client secret: %w", err)
	}
	plain, err := io.ReadAll(io.LimitReader(decrypted, maxSecretBytes+1))
	if err != nil {
		return "", fmt.Errorf("decrypt the client secret: %w", err)
	}
	if len(plain) > maxSecretBytes {
		return "", errors.New("the client secret is too long")
	}
	secret := strings.TrimRight(string(plain), "\r\n")
	if secret == "" {
		return "", errors.New("the client secret is empty")
	}
	return secret, nil
}

func (a Access) encryptedSecret() (io.ReadCloser, error) {
	if a.ClientSecretAge != "" {
		return io.NopCloser(strings.NewReader(strings.TrimSpace(a.ClientSecretAge))), nil
	}
	file, err := os.Open(a.ClientSecretAgeFile)
	if err != nil {
		return nil, fmt.Errorf("open the encrypted client secret: %w", err)
	}
	return file, nil
}
