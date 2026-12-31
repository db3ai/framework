// moduleZip writes the native module archive served by the local Go proxy.
package main

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// main packages one already reviewed module directory.
func main() {
	if len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: module-zip SOURCE DESTINATION MODULE@VERSION")
		os.Exit(2)
	}
	if err := writeModule(os.Args[1], os.Args[2], os.Args[3]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// writeModule writes a deterministic module zip with regular-file entries only.
func writeModule(source, destination, prefix string) error {
	output, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	writer := zip.NewWriter(output)
	walkError := filepath.WalkDir(source, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("unexpected module entry %s", path)
		}
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		return addFile(writer, path, prefix+"/"+filepath.ToSlash(relative))
	})
	return errors.Join(walkError, writer.Close(), output.Close())
}

// addFile streams one source file into the archive with a stable timestamp.
func addFile(writer *zip.Writer, source, name string) error {
	input, err := os.Open(source)
	if err != nil {
		return err
	}
	defer input.Close()
	header := &zip.FileHeader{
		Name: name, Method: zip.Deflate, Modified: time.Date(1980, 1, 1, 0, 0, 0, 0, time.UTC),
	}
	header.SetMode(0o644)
	output, err := writer.CreateHeader(header)
	if err != nil {
		return err
	}
	_, err = io.Copy(output, input)
	return err
}
