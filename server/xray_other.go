//go:build !linux

package main

import "os/exec"

func xraySysProc(cmd *exec.Cmd) {}
