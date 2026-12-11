package main

// `stella-saves-fs restore` brings a workspace's large files back without making the task wait for them.
//
// The restore script extracts the small files first, then runs this as root with the list of large files the export
// left out. It creates every listed file fresh, asks the kernel (fanotify permission events) to hold any open of it,
// and only then gives it its owner, size, mode and time and reports ready, so the task starts at once. The files
// download in the background, 16 ranges at a time; one a process opens jumps the queue. A file's held opens are let
// through only once its bytes match its sum; a process that never opens one never waits.
//
// A file that can't be fetched stays held (every open refused) and the restore is marked failed, so the next turn
// restores again; nothing ever reads a file part-written. With --eager (or where fanotify isn't available) everything
// downloads before ready, as restores always did.

import (
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// restoreProbeFlag answers 0 from a binary that can restore. An older binary rejects it as an unknown flag before it
// does anything else (it would otherwise take a positional `restore` for its mount).
const restoreProbeFlag = "-restore-probe"

type deferredFile struct {
	Path   string `json:"path"`
	Sha256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Mode   uint32 `json:"mode"`
	Mtime  int64  `json:"mtime"`

	fd       int
	next     int64 // the first byte no worker has taken yet
	left     int   // ranges still to land
	verifies int
	done     bool
	failed   bool
	settling bool    // its last range landed and its bytes are being checked
	waiters  []int32 // event fds of opens held until the file is whole
}

const (
	rangeBytes = 16 << 20
	workers    = 16
	attempts   = 8
)

type restorer struct {
	mu       sync.Mutex
	files    []*deferredFile
	byInode  map[[2]uint64]*deferredFile
	urgent   []*deferredFile
	cursor   int
	pending  int
	wake     *sync.Cond
	fan      int
	base     string
	auth     string
	client   *http.Client
	started  time.Time
	failures int
	failed   string
}

func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "%s stella-restore: %s\n", time.Now().UTC().Format("15:04:05.000"), fmt.Sprintf(format, args...))
}

func setTimes(fd int, mtimeMs int64) error {
	tv := unix.NsecToTimeval(mtimeMs * int64(time.Millisecond))
	return unix.Futimes(fd, []unix.Timeval{tv, tv})
}

// openParent walks to a file's folder one component at a time without following links, so nothing in the
// workspace can point a write outside it. A missing folder is made (the archive normally made it already).
func openParent(root int, rel string, uid, gid int) (int, string, error) {
	parts := strings.Split(rel, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return -1, "", fmt.Errorf("bad path %q", rel)
		}
	}
	dir, err := unix.Dup(root)
	if err != nil {
		return -1, "", err
	}
	for _, part := range parts[:len(parts)-1] {
		next, err := unix.Openat(dir, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if errors.Is(err, unix.ENOENT) {
			if err = unix.Mkdirat(dir, part, 0o755); err == nil || errors.Is(err, unix.EEXIST) {
				_ = unix.Fchownat(dir, part, uid, gid, unix.AT_SYMLINK_NOFOLLOW)
				next, err = unix.Openat(dir, part, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
			}
		}
		unix.Close(dir)
		if err != nil {
			return -1, "", fmt.Errorf("%s: %w", rel, err)
		}
		dir = next
	}
	return dir, parts[len(parts)-1], nil
}

// createFresh makes a new, empty inode only root can open: never one already at the path (the archive never puts one
// there; anything that is gets replaced), so root never writes through something a user prepared.
func createFresh(dir int, name string) (int, error) {
	for attempt := 0; attempt < 3; attempt++ {
		fd, err := unix.Openat(dir, name, unix.O_RDWR|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if !errors.Is(err, unix.EEXIST) {
			return fd, err
		}
		if err := unix.Unlinkat(dir, name, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			return -1, err
		}
	}
	return -1, fmt.Errorf("%s keeps reappearing", name)
}

type parentTimes struct {
	fd           int
	atime, mtime unix.Timespec
}

// prepare creates every file, holds opens of it when gate is set, and then gives it its final owner, size, mode and
// time; the hold comes first, so no process ever opens one before it is whole.
func (r *restorer) prepare(root string, uid, gid int, gate bool) error {
	rootFd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer unix.Close(rootFd)
	parents := map[[2]uint64]parentTimes{}
	defer func() {
		// Creating the files touched their folders' times: put back what the archive set.
		for _, parent := range parents {
			_ = unix.UtimesNanoAt(parent.fd, "", []unix.Timespec{parent.atime, parent.mtime}, unix.AT_EMPTY_PATH)
			unix.Close(parent.fd)
		}
	}()
	for _, file := range r.files {
		if _, err := hex.DecodeString(file.Sha256); err != nil || len(file.Sha256) != 64 || file.Size < 0 {
			return fmt.Errorf("bad entry for %s", file.Path)
		}
		dir, name, err := openParent(rootFd, file.Path, uid, gid)
		if err != nil {
			return err
		}
		var dirStat unix.Stat_t
		if err := unix.Fstat(dir, &dirStat); err != nil {
			unix.Close(dir)
			return err
		}
		key := [2]uint64{dirStat.Dev, dirStat.Ino}
		if _, seen := parents[key]; seen {
			unix.Close(dir)
			dir = parents[key].fd
		} else {
			parents[key] = parentTimes{fd: dir, atime: dirStat.Atim, mtime: dirStat.Mtim}
		}
		fd, err := createFresh(dir, name)
		if err != nil {
			return fmt.Errorf("%s: %w", file.Path, err)
		}
		file.fd = fd
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			return err
		}
		r.byInode[[2]uint64{st.Dev, st.Ino}] = file
		file.left = int((file.Size + rangeBytes - 1) / rangeBytes)
		if gate && file.left > 0 {
			// This process's own descriptor was opened before the mark, so its writes are never held.
			if err := unix.FanotifyMark(r.fan, unix.FAN_MARK_ADD, unix.FAN_OPEN_PERM|unix.FAN_OPEN_EXEC_PERM, fd, ""); err != nil {
				return fmt.Errorf("mark %s: %w", file.Path, err)
			}
		}
		if err := unix.Ftruncate(fd, file.Size); err != nil {
			return err
		}
		if err := unix.Fchmod(fd, file.Mode&0o7777); err != nil {
			return err
		}
		if err := unix.Fchown(fd, uid, gid); err != nil {
			return err
		}
		if err := unix.Fchmod(fd, file.Mode&0o7777); err != nil { // chown drops setuid/setgid bits
			return err
		}
		if err := setTimes(fd, file.Mtime); err != nil {
			return err
		}
		if file.left == 0 {
			file.done = true
			unix.Close(fd)
			continue
		}
		r.pending++
	}
	return nil
}

func (r *restorer) respond(eventFd int32, allow bool) {
	response := unix.FanotifyResponse{Fd: eventFd, Response: unix.FAN_ALLOW}
	if !allow {
		response.Response = unix.FAN_DENY
	}
	buf := (*[unsafe.Sizeof(response)]byte)(unsafe.Pointer(&response))[:]
	if _, err := unix.Write(r.fan, buf); err != nil {
		logf("respond: %v", err)
	}
	unix.Close(int(eventFd))
}

// watch answers the kernel's held opens: at once for a whole file, refused for a failed one, else when it is whole
// (and it goes first). A whole file stays marked, so later opens of it are answered here at once until this exits.
func (r *restorer) watch() {
	buf := make([]byte, 64<<10)
	size := int(unsafe.Sizeof(unix.FanotifyEventMetadata{}))
	for {
		n, err := unix.Read(r.fan, buf)
		if errors.Is(err, unix.EINTR) || errors.Is(err, unix.EAGAIN) {
			continue
		}
		if err != nil {
			// Out of descriptors and the like pass: the held opens wait for the next read, never for nothing.
			logf("fanotify read: %v", err)
			time.Sleep(50 * time.Millisecond)
			continue
		}
		for offset := 0; offset+size <= n; {
			event := (*unix.FanotifyEventMetadata)(unsafe.Pointer(&buf[offset]))
			if event.Event_len < uint32(size) {
				break
			}
			offset += int(event.Event_len)
			if event.Fd < 0 {
				continue
			}
			var st unix.Stat_t
			if err := unix.Fstat(int(event.Fd), &st); err != nil {
				r.respond(event.Fd, false)
				continue
			}
			r.mu.Lock()
			file := r.byInode[[2]uint64{st.Dev, st.Ino}]
			switch {
			case file == nil || file.done:
				r.mu.Unlock()
				r.respond(event.Fd, true)
			case file.failed:
				r.mu.Unlock()
				r.respond(event.Fd, false)
			default:
				if len(file.waiters) == 0 {
					logf("held open of %s (pid %d); fetching it first", file.Path, event.Pid)
					r.urgent = append(r.urgent, file)
				}
				file.waiters = append(file.waiters, event.Fd)
				r.mu.Unlock()
			}
		}
	}
}

type job struct {
	file     *deferredFile
	from, to int64 // inclusive
}

// take hands a worker the next range: files someone is waiting on first, then the list in order. It waits while
// every remaining range is out but a file being checked may need fetching again, and says no once all are settled.
func (r *restorer) take() (job, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for {
		for len(r.urgent) > 0 {
			file := r.urgent[0]
			if file.next < file.Size && !file.failed {
				return r.claim(file), true
			}
			r.urgent = r.urgent[1:]
		}
		for index := r.cursor; index < len(r.files); index++ {
			file := r.files[index]
			if file.next < file.Size && !file.failed {
				return r.claim(file), true
			}
			if index == r.cursor && (file.done || file.failed) {
				r.cursor++
			}
		}
		if r.pending == 0 {
			return job{}, false
		}
		r.wake.Wait()
	}
}

func (r *restorer) claim(file *deferredFile) job {
	from := file.next
	to := min(file.Size, from+rangeBytes) - 1
	file.next = to + 1
	return job{file: file, from: from, to: to}
}

func (r *restorer) fetch(j job) error {
	var last error
	for attempt := 1; attempt <= attempts; attempt++ {
		if attempt > 1 {
			time.Sleep(time.Duration(attempt*attempt) * 250 * time.Millisecond)
		}
		if last = r.fetchOnce(j); last == nil {
			return nil
		}
	}
	return last
}

func (r *restorer) fetchOnce(j job) error {
	request, err := http.NewRequest(http.MethodGet, r.base+"/"+j.file.Sha256, nil)
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+r.auth)
	request.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", j.from, j.to))
	response, err := r.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	want := fmt.Sprintf("bytes %d-%d/%d", j.from, j.to, j.file.Size)
	if response.StatusCode != http.StatusPartialContent || response.Header.Get("Content-Range") != want {
		return fmt.Errorf("HTTP %d %q, wanted %q", response.StatusCode, response.Header.Get("Content-Range"), want)
	}
	buf := make([]byte, 1<<20)
	position := j.from
	for {
		n, readErr := io.ReadFull(response.Body, buf)
		if n > 0 {
			if position+int64(n) > j.to+1 {
				return fmt.Errorf("range overran %s", want)
			}
			for written := 0; written < n; {
				w, err := unix.Pwrite(j.file.fd, buf[written:n], position+int64(written))
				if err != nil {
					return err
				}
				written += w
			}
			position += int64(n)
			// A write moves the file's time; put it back at once, so a save scan sees the file unchanged and doesn't
			// open (and wait on) a file that is still arriving.
			_ = setTimes(j.file.fd, j.file.Mtime)
		}
		if readErr == io.EOF || readErr == io.ErrUnexpectedEOF {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	if position != j.to+1 {
		return fmt.Errorf("short range %d/%d", position, j.to+1)
	}
	return nil
}

// verify reads the whole file back: a path-based truncate (which no open hold sees) or a bad range shows up here.
func verify(file *deferredFile) error {
	var st unix.Stat_t
	if err := unix.Fstat(file.fd, &st); err != nil {
		return err
	}
	if st.Size != file.Size {
		return fmt.Errorf("size %d, wanted %d", st.Size, file.Size)
	}
	hash := sha256.New()
	buf := make([]byte, 1<<20)
	for offset := int64(0); offset < file.Size; {
		n, err := unix.Pread(file.fd, buf, offset)
		if err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("short read at %d", offset)
		}
		hash.Write(buf[:n])
		offset += int64(n)
	}
	if sum := hex.EncodeToString(hash.Sum(nil)); sum != file.Sha256 {
		return fmt.Errorf("sum %s, wanted %s", sum[:12], file.Sha256[:12])
	}
	return nil
}

func (r *restorer) landed(file *deferredFile, err error) {
	r.mu.Lock()
	if file.done || file.failed {
		r.mu.Unlock()
		return
	}
	if err != nil {
		r.settle(file, err)
		return
	}
	file.left--
	if file.left > 0 || file.settling {
		r.mu.Unlock()
		return
	}
	file.settling = true
	r.mu.Unlock()
	checkErr := verify(file)
	r.mu.Lock()
	file.settling = false
	if checkErr != nil {
		file.verifies++
		if file.verifies < 3 {
			// Fetch it all again: something changed it while it arrived, or a range came back wrong.
			logf("%s did not match its sum (%v); fetching it again", file.Path, checkErr)
			_ = unix.Ftruncate(file.fd, 0)
			_ = unix.Ftruncate(file.fd, file.Size)
			file.next = 0
			file.left = int((file.Size + rangeBytes - 1) / rangeBytes)
			if len(file.waiters) > 0 {
				r.urgent = append(r.urgent, file)
			}
			r.wake.Broadcast()
			r.mu.Unlock()
			return
		}
	}
	r.settle(file, checkErr)
}

// settle finishes a file (whole, or failed for good) and answers its held opens; called with r.mu held, unlocks it.
func (r *restorer) settle(file *deferredFile, err error) {
	waiters := file.waiters
	file.waiters = nil
	if err != nil {
		file.failed = true
		r.failures++
		logf("could not restore %s: %v", file.Path, err)
		if r.failed != "" {
			_ = os.WriteFile(r.failed, []byte(file.Path+"\n"), 0o600)
		}
	} else {
		_ = setTimes(file.fd, file.Mtime)
		// The writer goes before anything held is let through, so a restored program never fails to start as busy.
		unix.Close(file.fd)
		file.fd = -1
		file.done = true
	}
	r.pending--
	r.wake.Broadcast()
	r.mu.Unlock()
	for _, waiter := range waiters {
		r.respond(waiter, err == nil)
	}
}

func (r *restorer) download() {
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				j, ok := r.take()
				if !ok {
					return
				}
				r.landed(j.file, r.fetch(j))
			}
		}()
	}
	wg.Wait()
}

func runRestore(args []string) {
	flags := flag.NewFlagSet("restore", flag.ExitOnError)
	root := flags.String("root", "/workspace/world", "the workspace the files belong in")
	list := flags.String("list", "", "the export's list of large files")
	base := flags.String("base", "", "the blob route, without the sha")
	ready := flags.String("ready", "", "created once every file is in place and held (or, with --eager, whole)")
	pendingFlag := flags.String("pending", "", "removed once every file is whole")
	failedFlag := flags.String("failed", "", "created when a file can't be restored")
	eager := flags.Bool("eager", false, "fetch everything before ready")
	uid := flags.Int("uid", 42424, "owner of the files")
	gid := flags.Int("gid", 42424, "group of the files")
	_ = flags.Parse(args)
	auth := os.Getenv("STELLA_WORLD_AUTH")
	os.Unsetenv("STELLA_WORLD_AUTH")
	if *list == "" || *base == "" || *ready == "" || auth == "" {
		logf("restore needs --list, --base, --ready and STELLA_WORLD_AUTH")
		os.Exit(2)
	}
	text, err := os.ReadFile(*list)
	if err != nil {
		logf("%v", err)
		os.Exit(1)
	}
	r := &restorer{
		byInode: map[[2]uint64]*deferredFile{},
		base:    *base,
		auth:    auth,
		started: time.Now(),
		failed:  *failedFlag,
		client: &http.Client{
			Timeout: 3 * time.Minute,
			// One connection per worker: ranges over a single HTTP/2 connection share its window.
			Transport: &http.Transport{
				Proxy:               http.ProxyFromEnvironment,
				MaxIdleConnsPerHost: workers,
				MaxConnsPerHost:     workers,
				TLSNextProto:        map[string]func(string, *tls.Conn) http.RoundTripper{},
			},
		},
	}
	r.wake = sync.NewCond(&r.mu)
	if err := json.Unmarshal(text, &r.files); err != nil {
		logf("list: %v", err)
		os.Exit(1)
	}
	var limit unix.Rlimit
	if unix.Getrlimit(unix.RLIMIT_NOFILE, &limit) == nil && limit.Cur < limit.Max {
		limit.Cur = limit.Max
		_ = unix.Setrlimit(unix.RLIMIT_NOFILE, &limit)
	}
	gate := false
	if !*eager {
		fan, fanErr := unix.FanotifyInit(
			unix.FAN_CLASS_CONTENT|unix.FAN_CLOEXEC|unix.FAN_UNLIMITED_QUEUE|unix.FAN_UNLIMITED_MARKS,
			unix.O_RDONLY|unix.O_LARGEFILE|unix.O_CLOEXEC,
		)
		if fanErr != nil {
			logf("fanotify unavailable (%v): fetching everything before ready", fanErr)
		} else {
			gate = true
			r.fan = fan
		}
	}
	if gate {
		// While this holds opens it must outlive memory pressure: if it died, held opens would get part-written files.
		_ = os.WriteFile("/proc/self/oom_score_adj", []byte("-1000"), 0)
		// A restore replaced by a newer one (its tree already deleted) refuses what it holds, then goes.
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
		go func() {
			<-stop
			r.mu.Lock()
			for _, file := range r.files {
				for _, waiter := range file.waiters {
					r.respond(waiter, false)
				}
				file.waiters = nil
			}
			os.Exit(0)
		}()
	}
	if err := r.prepare(*root, *uid, *gid, gate); err != nil {
		logf("prepare: %v", err)
		os.Exit(1)
	}
	var bytes int64
	for _, file := range r.files {
		bytes += file.Size
	}
	signalReady := func() {
		if err := os.WriteFile(*ready, []byte(fmt.Sprintf("files=%d bytes=%d gated=%t prepareMs=%d ms=%d\n", len(r.files), bytes, gate, time.Since(r.started).Milliseconds(), time.Since(r.started).Milliseconds())), 0o600); err != nil {
			logf("ready: %v", err)
			os.Exit(1)
		}
	}
	if gate {
		go r.watch()
		// The task's own work comes first: the download takes what CPU is left.
		_ = unix.Setpriority(unix.PRIO_PROCESS, 0, 10)
		signalReady()
	}
	if r.pending > 0 {
		r.download()
	}
	elapsed := time.Since(r.started)
	logf("files=%d bytes=%d ms=%d MBps=%.1f failed=%d gated=%t", len(r.files), bytes, elapsed.Milliseconds(), float64(bytes)/elapsed.Seconds()/1e6, r.failures, gate)
	if r.failures > 0 {
		if !gate {
			os.Exit(1)
		}
		// The failed files stay held (every open refused) for as long as this lives; the failed flag makes the next
		// turn restore again. Nothing ever reads one part-written.
		select {}
	}
	if *pendingFlag != "" {
		_ = os.Remove(*pendingFlag)
	}
	if !gate {
		signalReady()
	}
}
