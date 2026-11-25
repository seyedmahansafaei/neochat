package main

import (
	"os/exec"
	"syscall"
)

// xraySysProc makes the kernel stop Xray when NeoChat dies, so no orphan keeps the port.
func xraySysProc(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
}
