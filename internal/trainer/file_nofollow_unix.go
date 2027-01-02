//go:build unix

package trainer

import "syscall"

const openNoFollowFlag = syscall.O_NOFOLLOW
