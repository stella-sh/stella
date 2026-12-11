// `stella-saves-fs drive` serves the user's whole Drive at a task's /workspace/world/drive, without downloading it.
//
// The view is a union of two layers. The Drive itself is listed a folder at a time and a file's bytes are fetched the
// first time something opens it (into a cache outside the view). What the task changes lives in a local folder, the
// store: a new file, or a Drive file copied there the first time it is opened for writing ("copied up", remembering the
// Drive version it came from). A Drive file the task deletes is remembered too (a deletion, with the version it saw).
// The turn's executor saves the store's files and the deletions to the Drive when the turn ends, then settles: the
// saved copies leave the store, and the view shows the Drive's own again.
//
// The daemon reaches the Drive only through the turn running in this container: the executor connects to the control
// socket (root's alone) and relays the two calls the view needs through its turn broker. Between turns nothing that
// needs the Drive answers; it fails with EIO after a short wait rather than showing a partial folder.
//
// Only the task's own user changes the view; root (Stella's own scripts) reads it, and its metadata no-ops (the
// workspace boundary check chowns and chmods the mount point) succeed without changing anything. The daemon itself runs
// as a user of its own: the store, the cache and the journal are its alone, out of the task's reach.
package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

const (
	driveProbeFlag   = "-drive-probe"
	listFresh        = 10 * time.Second
	attrFresh        = time.Second
	linkWait         = 20 * time.Second
	rpcTimeout       = 60 * time.Second
	locateBatch      = 64
	subtreePages     = 6 // flat pages (of up to 2,500 files) one listing reads ahead
	cacheMaxBytes    = int64(2) << 30
	downloadsAtOnce  = 8
	downloadTimeout  = 30 * time.Minute
	treeRoute        = "/api/cloud/drive/tree"
	locateRoute      = "/api/cloud/drive/locate"
	reservedRootName = ".stella"
)

type remoteEntry struct {
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	SizeBytes int64  `json:"sizeBytes"`
	UpdatedAt int64  `json:"updatedAt"`
	Hidden    bool   `json:"hidden"`
}

type driveListing struct {
	mu      sync.Mutex
	entries map[string]remoteEntry
	order   []remoteEntry
	fetched time.Time
	err     syscall.Errno
}

// base is the Drive version a store file was copied up from (sha empty when its bytes were never read).
type driveBase struct {
	UpdatedAt int64  `json:"updatedAt"`
	Size      int64  `json:"size"`
	Sha       string `json:"sha,omitempty"`
}

type journal struct {
	Bases     map[string]driveBase `json:"bases"`
	Deletions map[string]int64     `json:"deletions"`
	// Drive folders the task removed (once empty): hidden while deletions in them are pending, or until something is
	// made in them again.
	RemovedDirs map[string]bool `json:"removedDirs"`
	// Deletions that are the source half of a rename (source -> destination): the source goes only once the
	// destination's bytes are in the Drive.
	Moves map[string]string `json:"moves"`
}

type located struct {
	url       string
	updatedAt int64
	size      int64
	expires   time.Time
}

type cached struct {
	mu      sync.Mutex
	cond    *sync.Cond
	file    string
	version int64 // the Drive version these bytes are (updatedAt)
	cancel  context.CancelFunc
	active  bool // downloading now (past its wait for room)
	size    int64
	have    int64
	done    bool
	err     syscall.Errno
	sha     string
	opens   int
	used    time.Time
	started bool
}

type driveFS struct {
	store, cacheDir, statePath string
	uid, gid                   uint32

	mu        sync.Mutex
	j         journal
	lists     map[string]*driveListing
	urls      map[string]located
	cache     map[string]*cached
	opens     map[uint64]int // open store files, by inode (a renamed open file stays open)
	pathLocks map[string]*sync.Mutex
	// The Drive version of each file the task has read through the view: what a rewrite of it replaces.
	read map[string]int64
	// Downloads running, and the cond (on mu) a download waits on for its turn and its room in the cache.
	running int
	room    *sync.Cond

	linkMu   sync.Mutex
	linkCond *sync.Cond
	link     *execLink
}

var drive *driveFS

func joinRel(dir, name string) string {
	if dir == "" {
		return name
	}
	return dir + "/" + name
}

func parentOf(rel string) (string, string) {
	at := strings.LastIndexByte(rel, '/')
	if at < 0 {
		return "", rel
	}
	return rel[:at], rel[at+1:]
}

func (d *driveFS) storePath(rel string) string {
	if rel == "" {
		return d.store
	}
	return filepath.Join(d.store, filepath.FromSlash(rel))
}

// ---- state ----

func (d *driveFS) loadState() {
	d.j = journal{Bases: map[string]driveBase{}, Deletions: map[string]int64{}, RemovedDirs: map[string]bool{}, Moves: map[string]string{}}
	raw, err := os.ReadFile(d.statePath)
	if err != nil {
		return
	}
	var loaded journal
	if json.Unmarshal(raw, &loaded) != nil {
		return
	}
	if loaded.Bases != nil {
		d.j.Bases = loaded.Bases
	}
	if loaded.Deletions != nil {
		d.j.Deletions = loaded.Deletions
	}
	if loaded.RemovedDirs != nil {
		d.j.RemovedDirs = loaded.RemovedDirs
	}
	if loaded.Moves != nil {
		d.j.Moves = loaded.Moves
	}
	d.retireRemovedDirsLocked()
}

// retireRemovedDirsLocked forgets removed folders with no deletion pending in them: once those are answered the Drive
// shows what it has there (nothing, or the files it kept or got since). d.mu is held (or the daemon is starting).
func (d *driveFS) retireRemovedDirsLocked() {
	for dir := range d.j.RemovedDirs {
		pending := false
		for rel := range d.j.Deletions {
			if strings.HasPrefix(rel, dir+"/") {
				pending = true
				break
			}
		}
		if !pending {
			delete(d.j.RemovedDirs, dir)
		}
	}
}

// saveStateLocked writes the journal; d.mu is held.
func (d *driveFS) saveStateLocked() {
	raw, err := json.Marshal(d.j)
	if err != nil {
		return
	}
	tmp := d.statePath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		log.Printf("journal write: %v", err)
		return
	}
	if err := os.Rename(tmp, d.statePath); err != nil {
		log.Printf("journal rename: %v", err)
	}
}

func (d *driveFS) pathLock(rel string) *sync.Mutex {
	d.mu.Lock()
	defer d.mu.Unlock()
	lock := d.pathLocks[rel]
	if lock == nil {
		lock = &sync.Mutex{}
		d.pathLocks[rel] = lock
	}
	return lock
}

// ---- executor link ----

type rpcReply struct {
	Status int    `json:"status"`
	Text   string `json:"text"`
}

type execLink struct {
	conn    net.Conn
	writeMu sync.Mutex
	mu      sync.Mutex
	pending map[string]chan rpcReply
	next    int64
	closed  bool
}

func (l *execLink) send(value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	l.writeMu.Lock()
	defer l.writeMu.Unlock()
	_, err = l.conn.Write(append(raw, '\n'))
	return err
}

func (l *execLink) fail() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	l.closed = true
	for id, ch := range l.pending {
		close(ch)
		delete(l.pending, id)
	}
	l.conn.Close()
}

func (d *driveFS) currentLink() *execLink {
	deadline := time.Now().Add(linkWait)
	d.linkMu.Lock()
	defer d.linkMu.Unlock()
	for d.link == nil {
		left := time.Until(deadline)
		if left <= 0 {
			return nil
		}
		timer := time.AfterFunc(left, func() {
			d.linkMu.Lock()
			d.linkCond.Broadcast()
			d.linkMu.Unlock()
		})
		d.linkCond.Wait()
		timer.Stop()
	}
	return d.link
}

// post relays one broker call through the turn's executor.
func (d *driveFS) post(route string, body any, out any) syscall.Errno {
	link := d.currentLink()
	if link == nil {
		log.Printf("%s: no turn is running", route)
		return syscall.EIO
	}
	link.mu.Lock()
	if link.closed {
		link.mu.Unlock()
		return syscall.EIO
	}
	link.next++
	id := "d" + strconv.FormatInt(link.next, 10)
	ch := make(chan rpcReply, 1)
	link.pending[id] = ch
	link.mu.Unlock()
	if err := link.send(map[string]any{"t": "rpc", "id": id, "route": route, "body": body}); err != nil {
		link.fail()
		return syscall.EIO
	}
	select {
	case reply, ok := <-ch:
		if !ok {
			return syscall.EIO
		}
		if reply.Status == http.StatusNotFound {
			return syscall.ENOENT
		}
		if reply.Status < 200 || reply.Status >= 300 {
			log.Printf("%s: %d %s", route, reply.Status, truncate(reply.Text, 300))
			return syscall.EIO
		}
		if json.Unmarshal([]byte(reply.Text), out) != nil {
			return syscall.EIO
		}
		return 0
	case <-time.After(rpcTimeout):
		link.mu.Lock()
		delete(link.pending, id)
		link.mu.Unlock()
		return syscall.EIO
	}
}

func truncate(value string, max int) string {
	if len(value) > max {
		return value[:max]
	}
	return value
}

func (d *driveFS) serveControl(listener net.Listener) {
	for {
		conn, err := listener.Accept()
		if err != nil {
			log.Printf("control accept: %v", err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go d.serveConn(conn)
	}
}

func (d *driveFS) serveConn(conn net.Conn) {
	link := &execLink{conn: conn, pending: map[string]chan rpcReply{}}
	reader := bufio.NewReaderSize(conn, 1<<20)
	attached := false
	defer func() {
		link.fail()
		if attached {
			d.linkMu.Lock()
			if d.link == link {
				d.link = nil
			}
			d.linkMu.Unlock()
		}
	}()
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			var message struct {
				T      string          `json:"t"`
				ID     string          `json:"id"`
				Op     string          `json:"op"`
				Status int             `json:"status"`
				Text   string          `json:"text"`
				Args   json.RawMessage `json:"args"`
			}
			if json.Unmarshal(line, &message) == nil {
				switch message.T {
				case "attach":
					d.linkMu.Lock()
					old := d.link
					d.link = link
					attached = true
					d.linkCond.Broadcast()
					d.linkMu.Unlock()
					if old != nil && old != link {
						old.fail()
					}
					// A new turn sees the Drive as it is now, and has read none of it yet: a rewrite of a file only an earlier
					// turn read is saved beside it. A file an earlier turn read and changed (staged, with its base in the
					// journal) keeps that read, so continuing the edit still replaces the version it came from.
					d.mu.Lock()
					d.lists = map[string]*driveListing{}
					d.urls = map[string]located{}
					kept := map[string]int64{}
					for rel, base := range d.j.Bases {
						if version, ok := d.read[rel]; ok && version == base.UpdatedAt {
							kept[rel] = version
						}
					}
					d.read = kept
					d.retireRemovedDirsLocked()
					d.mu.Unlock()
					link.send(map[string]any{"t": "attached"})
				case "reply":
					link.mu.Lock()
					ch := link.pending[message.ID]
					delete(link.pending, message.ID)
					link.mu.Unlock()
					if ch != nil {
						ch <- rpcReply{Status: message.Status, Text: message.Text}
					}
				case "call":
					go func(id, op string, args json.RawMessage) {
						value, callErr := d.control(op, args)
						reply := map[string]any{"t": "result", "id": id, "ok": callErr == nil}
						if callErr != nil {
							reply["error"] = callErr.Error()
						} else {
							reply["value"] = value
						}
						link.send(reply)
					}(message.ID, message.Op, message.Args)
				}
			}
		}
		if err != nil {
			return
		}
	}
}

type settleArgs struct {
	// Store files whose bytes are in the Drive now: they leave the store if still exactly as the executor read them.
	Evict []evictItem `json:"evict"`
	// Deletions the Drive answered (done, or refused because the file changed since): either way they are over.
	Finished []string `json:"finished"`
}

// evictItem is a store file exactly as the executor saved it: the same inode, size and times.
type evictItem struct {
	Path    string  `json:"path"`
	Ino     uint64  `json:"ino"`
	Size    int64   `json:"size"`
	MtimeMs float64 `json:"mtimeMs"`
	CtimeMs float64 `json:"ctimeMs"`
}

func (d *driveFS) control(op string, args json.RawMessage) (any, error) {
	switch op {
	case "journal":
		d.mu.Lock()
		defer d.mu.Unlock()
		bases := map[string]driveBase{}
		for key, value := range d.j.Bases {
			bases[key] = value
		}
		deletions := map[string]int64{}
		for key, value := range d.j.Deletions {
			deletions[key] = value
		}
		moves := map[string]string{}
		for key, value := range d.j.Moves {
			moves[key] = value
		}
		return map[string]any{"bases": bases, "deletions": deletions, "moves": moves}, nil
	case "settle":
		var input settleArgs
		if err := json.Unmarshal(args, &input); err != nil {
			return nil, err
		}
		evicted := []string{}
		for _, item := range input.Evict {
			if d.evict(item) {
				evicted = append(evicted, item.Path)
			}
		}
		d.mu.Lock()
		for _, rel := range input.Finished {
			delete(d.j.Deletions, rel)
			delete(d.j.Moves, rel)
		}
		d.retireRemovedDirsLocked()
		d.lists = map[string]*driveListing{}
		d.saveStateLocked()
		d.mu.Unlock()
		return map[string]any{"evicted": evicted}, nil
	case "stat":
		var input struct {
			Paths []string `json:"paths"`
		}
		if err := json.Unmarshal(args, &input); err != nil {
			return nil, err
		}
		files := []map[string]any{}
		for _, rel := range input.Paths {
			rel = strings.Trim(rel, "/")
			if rel == "" || len(files) >= 100 {
				continue
			}
			e, errno := d.resolve(rel)
			if errno != 0 || e.kind != "file" {
				continue
			}
			files = append(files, map[string]any{"path": rel, "size": e.size, "updatedAt": e.mtimeMs, "inStore": e.inStore})
		}
		return map[string]any{"files": files}, nil
	}
	return nil, fmt.Errorf("unknown call %q", op)
}

// evict removes a saved store file if it is still exactly the file the executor saved (same inode, size and times:
// any write since moves its ctime) and nothing has it open. Store opens take the path's lock, as this does.
func (d *driveFS) evict(item evictItem) bool {
	rel := item.Path
	lock := d.pathLock(rel)
	lock.Lock()
	defer lock.Unlock()
	target := d.storePath(rel)
	var st syscall.Stat_t
	if syscall.Lstat(target, &st) != nil || st.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return false
	}
	near := func(a, b float64) bool { return a-b < 0.01 && b-a < 0.01 }
	mtime := float64(st.Mtim.Sec)*1000 + float64(st.Mtim.Nsec)/1e6
	ctime := float64(st.Ctim.Sec)*1000 + float64(st.Ctim.Nsec)/1e6
	if st.Ino != item.Ino || st.Size != item.Size || !near(mtime, item.MtimeMs) || !near(ctime, item.CtimeMs) {
		return false
	}
	d.mu.Lock()
	open := d.opens[st.Ino]
	d.mu.Unlock()
	if open > 0 {
		return false
	}
	if syscall.Unlink(target) != nil {
		return false
	}
	d.mu.Lock()
	delete(d.j.Bases, rel)
	d.mu.Unlock()
	// Folders the eviction emptied go too (the Drive's own copy keeps them in the view).
	for dir, _ := parentOf(rel); dir != ""; dir, _ = parentOf(dir) {
		if syscall.Rmdir(d.storePath(dir)) != nil {
			break
		}
	}
	return true
}

// ---- remote listing ----

type flatFile struct {
	Path      string `json:"path"`
	SizeBytes int64  `json:"sizeBytes"`
	UpdatedAt int64  `json:"updatedAt"`
	Unlisted  bool   `json:"unlisted"`
}

func hiddenRel(rel string) bool {
	for _, segment := range strings.Split(rel, "/") {
		if strings.HasPrefix(segment, ".") {
			return true
		}
	}
	return false
}

// addEntry adds e to a listing being built (a file and a folder of one name: the folder wins).
func addEntry(l *driveListing, e remoteEntry) {
	if old, ok := l.entries[e.Name]; ok {
		if old.Kind == "dir" || e.Kind == "file" {
			return
		}
		for i := range l.order {
			if l.order[i].Name == e.Name {
				l.order[i] = e
			}
		}
		l.entries[e.Name] = e
		return
	}
	l.entries[e.Name] = e
	l.order = append(l.order, e)
}

// readAhead lists the Drive under dir flat, a few pages at most, and keeps a fresh listing of every folder below dir
// that this read saw whole, so walking the Drive (find, ls -R) costs a handful of calls rather than one per folder.
// It returns dir's own listing when the read covered all of dir.
func (d *driveFS) readAhead(dir string) *driveListing {
	files := []flatFile{}
	after, done := "", false
	for page := 0; page < subtreePages; page++ {
		body := map[string]any{"path": dir, "flat": true}
		if after != "" {
			body["after"] = after
		}
		var answer struct {
			Files []flatFile `json:"files"`
			Next  string     `json:"next"`
		}
		if d.post(treeRoute, body, &answer) != 0 {
			return nil
		}
		files = append(files, answer.Files...)
		if answer.Next == "" {
			done = true
			break
		}
		after = answer.Next
	}
	now := time.Now()
	built := map[string]*driveListing{}
	listing := func(folder string) *driveListing {
		l := built[folder]
		if l == nil {
			l = &driveListing{entries: map[string]remoteEntry{}, fetched: now}
			built[folder] = l
		}
		return l
	}
	listing(dir)
	for _, f := range files {
		segments := strings.Split(f.Path, "/")
		valid := true
		for _, segment := range segments {
			if segment == "" || segment == "." || segment == ".." {
				valid = false
			}
		}
		if !valid || (dir == "" && segments[0] == reservedRootName) {
			continue
		}
		folder := dir
		for i, name := range segments {
			l := listing(folder)
			hidden := strings.HasPrefix(name, ".") && !hiddenRel(folder)
			if i == len(segments)-1 {
				addEntry(l, remoteEntry{Name: name, Kind: "file", SizeBytes: f.SizeBytes, UpdatedAt: f.UpdatedAt, Hidden: hidden || f.Unlisted})
				break
			}
			addEntry(l, remoteEntry{Name: name, Kind: "dir", Hidden: hidden})
			folder = joinRel(folder, name)
		}
	}
	d.mu.Lock()
	for folder, l := range built {
		// A folder is whole once the read went past everything under it.
		if folder != dir && (done || !strings.HasPrefix(after, folder+"/")) {
			d.lists[folder] = l
		}
	}
	d.mu.Unlock()
	if !done {
		return nil
	}
	return built[dir]
}

func (d *driveFS) listRemote(dir string) (*driveListing, syscall.Errno) {
	d.mu.Lock()
	entry := d.lists[dir]
	if entry == nil {
		entry = &driveListing{}
		d.lists[dir] = entry
	}
	d.mu.Unlock()
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.entries != nil && time.Since(entry.fetched) < listFresh {
		return entry, 0
	}
	if whole := d.readAhead(dir); whole != nil {
		entry.entries, entry.order, entry.fetched = whole.entries, whole.order, whole.fetched
		return entry, 0
	}
	entries := map[string]remoteEntry{}
	order := []remoteEntry{}
	after := ""
	for page := 0; page < 10_000; page++ {
		body := map[string]any{"path": dir}
		if after != "" {
			body["after"] = after
		}
		var answer struct {
			Entries []remoteEntry `json:"entries"`
			Next    string        `json:"next"`
		}
		if errno := d.post(treeRoute, body, &answer); errno != 0 {
			if entry.entries != nil {
				return entry, 0
			}
			return nil, errno
		}
		for _, e := range answer.Entries {
			if e.Name == "" || strings.ContainsRune(e.Name, '/') || e.Name == "." || e.Name == ".." {
				continue
			}
			if dir == "" && e.Name == reservedRootName {
				continue
			}
			if old, ok := entries[e.Name]; ok {
				// A file and a folder of one name: the folder wins.
				if old.Kind == "dir" {
					continue
				}
				for i := range order {
					if order[i].Name == e.Name {
						order[i] = e
					}
				}
				entries[e.Name] = e
				continue
			}
			entries[e.Name] = e
			order = append(order, e)
		}
		if answer.Next == "" {
			break
		}
		after = answer.Next
	}
	entry.entries, entry.order, entry.fetched = entries, order, time.Now()
	return entry, 0
}

// remoteHasDir reports whether the Drive itself has the folder rel (cheaply: from its parent's driveListing).
func (d *driveFS) remoteHasDir(rel string) (bool, syscall.Errno) {
	if rel == "" {
		return true, 0
	}
	parent, name := parentOf(rel)
	if has, errno := d.remoteHasDir(parent); errno != 0 || !has {
		return false, errno
	}
	list, errno := d.listRemote(parent)
	if errno != 0 {
		return false, errno
	}
	list.mu.Lock()
	e, ok := list.entries[name]
	list.mu.Unlock()
	return ok && e.Kind == "dir", 0
}

func (d *driveFS) remoteEntry(rel string) (remoteEntry, bool, syscall.Errno) {
	parent, name := parentOf(rel)
	if has, errno := d.remoteHasDir(parent); errno != 0 || !has {
		return remoteEntry{}, false, errno
	}
	list, errno := d.listRemote(parent)
	if errno != 0 {
		return remoteEntry{}, false, errno
	}
	list.mu.Lock()
	e, ok := list.entries[name]
	list.mu.Unlock()
	return e, ok, 0
}

// ---- the union ----

type resolved struct {
	kind    string // file, dir, symlink
	inStore bool
	size    int64
	mtimeMs int64
	mode    uint32
	remote  remoteEntry
	hasLive bool // the Drive has a live (not deleted) file or folder at this path
}

func (d *driveFS) removedDir(rel string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	for probe := rel; probe != ""; probe, _ = parentOf(probe) {
		if d.j.RemovedDirs[probe] {
			return true
		}
	}
	return false
}

// resolve finds what the view shows at rel.
func (d *driveFS) resolve(rel string) (resolved, syscall.Errno) {
	if rel == "" {
		return resolved{kind: "dir", mode: 0o750, inStore: true}, 0
	}
	if rel == reservedRootName || strings.HasPrefix(rel, reservedRootName+"/") {
		return resolved{}, syscall.ENOENT
	}
	var st syscall.Stat_t
	stored := syscall.Lstat(d.storePath(rel), &st) == nil
	out := resolved{}
	if stored {
		out.inStore = true
		out.size = st.Size
		out.mtimeMs = st.Mtim.Sec*1000 + st.Mtim.Nsec/1_000_000
		out.mode = st.Mode & 0o7777
		switch st.Mode & syscall.S_IFMT {
		case syscall.S_IFDIR:
			out.kind = "dir"
		case syscall.S_IFLNK:
			out.kind = "symlink"
		case syscall.S_IFREG:
			out.kind = "file"
		default:
			return resolved{}, syscall.ENOENT
		}
	}
	if !stored && d.removedDir(rel) {
		return resolved{}, syscall.ENOENT
	}
	e, ok, errno := d.remoteEntry(rel)
	if errno != 0 && errno != syscall.ENOENT {
		if stored {
			return out, 0
		}
		return resolved{}, errno
	}
	if ok {
		d.mu.Lock()
		_, deleted := d.j.Deletions[rel]
		d.mu.Unlock()
		live := !(e.Kind == "file" && deleted) && !(e.Kind == "dir" && d.removedDir(rel))
		if live {
			out.hasLive = true
			out.remote = e
		}
		if !stored && live {
			out.kind = e.Kind
			out.size = e.SizeBytes
			out.mtimeMs = e.UpdatedAt
			if e.Kind == "dir" {
				out.mode = 0o755
			} else {
				out.mode = 0o644
			}
		}
	}
	if out.kind == "" {
		return resolved{}, syscall.ENOENT
	}
	return out, 0
}

// ---- downloads ----

// locate returns a signed link to the Drive's file at rel, asking for its folder-mates' at once. A link is reused only
// for the version it was issued for: want is the version the view shows (0: whatever the Drive has).
func (d *driveFS) locate(rel string, want int64) (located, syscall.Errno) {
	usable := func(hit located) bool {
		return time.Now().Before(hit.expires) && (want == 0 || hit.updatedAt == want)
	}
	d.mu.Lock()
	hit, ok := d.urls[rel]
	d.mu.Unlock()
	if ok && usable(hit) {
		return hit, 0
	}
	paths := []string{rel}
	parent, _ := parentOf(rel)
	d.mu.Lock()
	list := d.lists[parent]
	d.mu.Unlock()
	if list != nil {
		list.mu.Lock()
		for _, e := range list.order {
			if len(paths) >= locateBatch {
				break
			}
			sibling := joinRel(parent, e.Name)
			if e.Kind != "file" || sibling == rel {
				continue
			}
			d.mu.Lock()
			known, have := d.urls[sibling]
			d.mu.Unlock()
			if !have || time.Now().After(known.expires) || known.updatedAt != e.UpdatedAt {
				paths = append(paths, sibling)
			}
		}
		list.mu.Unlock()
	}
	var answer struct {
		Files []struct {
			Path      string `json:"path"`
			SizeBytes int64  `json:"sizeBytes"`
			UpdatedAt int64  `json:"updatedAt"`
			URL       string `json:"url"`
		} `json:"files"`
		ExpiresAt int64 `json:"expiresAt"`
	}
	if errno := d.post(locateRoute, map[string]any{"paths": paths}, &answer); errno != 0 {
		return located{}, errno
	}
	expires := time.UnixMilli(answer.ExpiresAt).Add(-2 * time.Minute)
	if answer.ExpiresAt == 0 {
		expires = time.Now().Add(20 * time.Minute)
	}
	d.mu.Lock()
	for _, file := range answer.Files {
		d.urls[file.Path] = located{url: file.URL, updatedAt: file.UpdatedAt, size: file.SizeBytes, expires: expires}
	}
	hit, ok = d.urls[rel]
	if ok && want != 0 && hit.updatedAt != want {
		// The Drive moved on since the folder was listed: list it again, and read the version it has now.
		delete(d.lists, parent)
	}
	d.mu.Unlock()
	if !ok {
		return located{}, syscall.ENOENT
	}
	return hit, 0
}

func cacheKey(rel string, updatedAt int64) string {
	hash := fnv.New64a()
	hash.Write([]byte(rel))
	return strconv.FormatUint(hash.Sum64(), 16) + "-" + strconv.FormatInt(updatedAt, 10)
}

// fetchCached starts (once) downloading the Drive's file at rel into the cache and returns its entry, pinned (opens+1).
// The entry is keyed by the version the Drive gives a link for, so its bytes are always that version's.
func (d *driveFS) fetchCached(rel string, e remoteEntry) (*cached, syscall.Errno) {
	where, errno := d.locate(rel, e.UpdatedAt)
	if errno != 0 {
		return nil, errno
	}
	key := cacheKey(rel, where.updatedAt)
	d.mu.Lock()
	c := d.cache[key]
	if c == nil {
		c = &cached{file: filepath.Join(d.cacheDir, key), size: where.size, version: where.updatedAt}
		c.cond = sync.NewCond(&c.mu)
		d.cache[key] = c
	}
	c.opens++
	c.used = time.Now()
	d.mu.Unlock()
	c.mu.Lock()
	if c.done && c.err != 0 {
		// A failed (or abandoned) download is tried again by the next open.
		c.done, c.err, c.started, c.have = false, 0, false, 0
	}
	start := !c.started
	c.started = true
	c.mu.Unlock()
	if start {
		go d.download(rel, where, c)
	}
	return c, 0
}

// release unpins an entry; a download nobody waits for any more stops, and the cache is trimmed back to its size.
func (d *driveFS) release(c *cached) {
	d.mu.Lock()
	c.opens--
	c.used = time.Now()
	abandoned := c.opens <= 0
	d.mu.Unlock()
	if abandoned {
		c.mu.Lock()
		if !c.done && c.cancel != nil {
			c.cancel()
		}
		c.mu.Unlock()
	}
	d.trimCache()
}

// cacheBytesLocked is what the cache holds or is fetching, besides skip; d.mu is held.
func (d *driveFS) cacheBytesLocked(skip *cached) int64 {
	var total int64
	for _, c := range d.cache {
		if c == skip {
			continue
		}
		c.mu.Lock()
		if c.active || (c.done && c.err == 0) {
			total += c.size
		}
		c.mu.Unlock()
	}
	return total
}

func (d *driveFS) download(rel string, where located, c *cached) {
	ctx, cancel := context.WithTimeout(context.Background(), downloadTimeout)
	defer cancel()
	finish := func(errno syscall.Errno, sha string) {
		if errno != 0 {
			// Before the entry says it failed: a retry that follows writes a fresh file, from a fresh link and listing
			// (the Drive may have moved on since).
			os.Remove(c.file)
			if errno != syscall.EINTR {
				parent, _ := parentOf(rel)
				d.mu.Lock()
				delete(d.urls, rel)
				delete(d.lists, parent)
				d.mu.Unlock()
			}
		}
		c.mu.Lock()
		c.done, c.err, c.sha, c.cancel, c.active = true, errno, sha, nil, false
		c.cond.Broadcast()
		c.mu.Unlock()
	}
	c.mu.Lock()
	c.cancel = cancel
	c.mu.Unlock()
	// Wait for a turn among the running downloads and for room in the cache (one download runs whatever its size).
	d.mu.Lock()
	for {
		if ctx.Err() != nil {
			d.mu.Unlock()
			finish(syscall.EINTR, "")
			return
		}
		if d.running < downloadsAtOnce {
			d.trimCacheLocked(c)
			if d.running == 0 || d.cacheBytesLocked(c)+c.size <= cacheMaxBytes {
				break
			}
		}
		stop := context.AfterFunc(ctx, func() {
			d.mu.Lock()
			d.room.Broadcast()
			d.mu.Unlock()
		})
		d.room.Wait()
		stop()
	}
	d.running++
	c.mu.Lock()
	c.active = true
	c.mu.Unlock()
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		d.running--
		d.room.Broadcast()
		d.mu.Unlock()
		d.trimCache()
	}()
	out, err := os.OpenFile(c.file, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		finish(syscall.EIO, "")
		return
	}
	defer out.Close()
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, where.url, nil)
	response, err := downloadClient.Do(request)
	if err != nil {
		if ctx.Err() == nil {
			log.Printf("download %q: %v", rel, err)
		}
		finish(syscall.EIO, "")
		return
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		log.Printf("download %q: %d", rel, response.StatusCode)
		d.mu.Lock()
		delete(d.urls, rel)
		d.mu.Unlock()
		finish(syscall.EIO, "")
		return
	}
	hash := sha256.New()
	buffer := make([]byte, 1<<20)
	var total int64
	for {
		n, readErr := response.Body.Read(buffer)
		if n > 0 {
			if total+int64(n) > c.size {
				log.Printf("download %q: more than %d bytes", rel, c.size)
				finish(syscall.EIO, "")
				return
			}
			if _, err := out.Write(buffer[:n]); err != nil {
				finish(syscall.EIO, "")
				return
			}
			hash.Write(buffer[:n])
			total += int64(n)
			c.mu.Lock()
			c.have = total
			c.cond.Broadcast()
			c.mu.Unlock()
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			finish(syscall.EIO, "")
			return
		}
	}
	if total != c.size {
		log.Printf("download %q: %d of %d bytes", rel, total, c.size)
		finish(syscall.EIO, "")
		return
	}
	finish(0, hex.EncodeToString(hash.Sum(nil)))
}

// waitFor blocks until the cache holds bytes up to end (or the whole file), or the download failed.
func (c *cached) waitFor(end int64) (int64, syscall.Errno) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for !c.done && c.have < end {
		c.cond.Wait()
	}
	if c.err != 0 {
		return 0, syscall.EIO
	}
	return c.size, 0
}

func (d *driveFS) trimCache() {
	d.mu.Lock()
	d.trimCacheLocked(nil)
	d.mu.Unlock()
}

// trimCacheLocked drops the least recently used finished (or failed) entries nobody has open until the cache fits,
// keeping room for keep's bytes too when given; d.mu is held.
func (d *driveFS) trimCacheLocked(keep *cached) {
	total := d.cacheBytesLocked(keep)
	if keep != nil {
		total += keep.size
	}
	keys := make([]string, 0, len(d.cache))
	for key := range d.cache {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(a, b int) bool { return d.cache[keys[a]].used.Before(d.cache[keys[b]].used) })
	for _, key := range keys {
		c := d.cache[key]
		if c == keep {
			continue
		}
		c.mu.Lock()
		idle := c.opens == 0 && (c.done || !c.started)
		failed := c.done && c.err != 0
		size := c.size
		c.mu.Unlock()
		if !idle || (total <= cacheMaxBytes && !failed) {
			continue
		}
		os.Remove(c.file)
		if !failed {
			total -= size
		}
		delete(d.cache, key)
	}
	d.room.Broadcast()
}

var downloadClient = &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 16}}

// ---- copy-up ----

func (d *driveFS) ensureStoreDir(rel string) syscall.Errno {
	if rel == "" {
		return 0
	}
	if err := os.MkdirAll(d.storePath(rel), 0o755); err != nil {
		return fs.ToErrno(err)
	}
	d.mu.Lock()
	changed := false
	for probe := rel; probe != ""; probe, _ = parentOf(probe) {
		if d.j.RemovedDirs[probe] {
			delete(d.j.RemovedDirs, probe)
			changed = true
		}
	}
	if changed {
		d.saveStateLocked()
	}
	d.mu.Unlock()
	return 0
}

// copyUp puts the Drive's file at rel into the store at dest (rel itself unless renaming), keeping its version as the
// base the save replaces. empty skips the download (the opener truncates it anyway).
func (d *driveFS) copyUp(rel string, e remoteEntry, dest string, empty bool) syscall.Errno {
	destDir, _ := parentOf(dest)
	if errno := d.ensureStoreDir(destDir); errno != 0 {
		return errno
	}
	tmp := d.storePath(dest) + ".stella-copy-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	// Truncated unread, the copy replaces only a version the task read here (none: the save keeps the Drive's file and
	// puts the task's beside it).
	d.mu.Lock()
	b := driveBase{UpdatedAt: d.read[rel], Size: e.SizeBytes}
	d.mu.Unlock()
	if empty {
		file, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			return fs.ToErrno(err)
		}
		file.Close()
	} else {
		c, errno := d.fetchCached(rel, e)
		if errno != 0 {
			return errno
		}
		defer d.release(c)
		size, errno := c.waitFor(1 << 62)
		if errno != 0 {
			return errno
		}
		// The copy holds this version's bytes, so saving it replaces this version (unless it is cut short unread:
		// Setattr).
		c.mu.Lock()
		b.Sha, b.Size, b.UpdatedAt = c.sha, size, c.version
		c.mu.Unlock()
		in, err := os.Open(c.file)
		if err != nil {
			return syscall.EIO
		}
		out, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err != nil {
			in.Close()
			return fs.ToErrno(err)
		}
		_, copyErr := io.Copy(out, in)
		in.Close()
		if closeErr := out.Close(); copyErr == nil {
			copyErr = closeErr
		}
		if copyErr != nil {
			os.Remove(tmp)
			return syscall.EIO
		}
	}
	modified := time.UnixMilli(e.UpdatedAt)
	os.Chtimes(tmp, modified, modified)
	if err := os.Rename(tmp, d.storePath(dest)); err != nil {
		os.Remove(tmp)
		return fs.ToErrno(err)
	}
	if dest == rel {
		d.mu.Lock()
		d.j.Bases[rel] = b
		d.saveStateLocked()
		d.mu.Unlock()
	}
	return 0
}

// overwriting notes that the Drive file at rel (if it shows) is being replaced by a store file, so the save replaces
// that version, and a deletion pending there becomes that replacement instead.
func (d *driveFS) overwritingLocked(rel string, r resolved) {
	if version, deleted := d.j.Deletions[rel]; deleted {
		delete(d.j.Deletions, rel)
		delete(d.j.Moves, rel)
		if _, has := d.j.Bases[rel]; !has {
			d.j.Bases[rel] = driveBase{UpdatedAt: version}
		}
		return
	}
	if _, has := d.j.Bases[rel]; has {
		return
	}
	if r.hasLive && r.remote.Kind == "file" {
		// Replaced unread, there is no version the save may replace: it keeps the Drive's file and saves beside it.
		d.j.Bases[rel] = driveBase{UpdatedAt: d.read[rel], Size: r.remote.SizeBytes}
	}
}

// removingLocked notes that the view no longer shows rel: a Drive file there (or the one it was copied up from) is
// deleted when the turn saves.
func (d *driveFS) removingLocked(rel string, r resolved) {
	// A rename's destination going away: its sources' deletions no longer wait for it.
	for source, destination := range d.j.Moves {
		if destination == rel {
			delete(d.j.Moves, source)
		}
	}
	if b, has := d.j.Bases[rel]; has {
		delete(d.j.Bases, rel)
		version := b.UpdatedAt
		if version == 0 && r.hasLive && r.remote.Kind == "file" {
			version = r.remote.UpdatedAt
		}
		if version != 0 {
			d.j.Deletions[rel] = version
		}
		return
	}
	if r.hasLive && r.remote.Kind == "file" {
		d.j.Deletions[rel] = r.remote.UpdatedAt
	}
}

// movingLocked repoints renames waiting on src (or on files under it) to dst; d.mu is held.
func (d *driveFS) movingLocked(src, dst string) {
	for source, destination := range d.j.Moves {
		if destination == src {
			d.j.Moves[source] = dst
		} else if strings.HasPrefix(destination, src+"/") {
			d.j.Moves[source] = dst + destination[len(src):]
		}
	}
}

// ---- nodes ----

type dnode struct {
	fs.Inode
}

var (
	_ fs.NodeLookuper   = (*dnode)(nil)
	_ fs.NodeGetattrer  = (*dnode)(nil)
	_ fs.NodeSetattrer  = (*dnode)(nil)
	_ fs.NodeReaddirer  = (*dnode)(nil)
	_ fs.NodeOpener     = (*dnode)(nil)
	_ fs.NodeCreater    = (*dnode)(nil)
	_ fs.NodeMkdirer    = (*dnode)(nil)
	_ fs.NodeUnlinker   = (*dnode)(nil)
	_ fs.NodeRmdirer    = (*dnode)(nil)
	_ fs.NodeRenamer    = (*dnode)(nil)
	_ fs.NodeSymlinker  = (*dnode)(nil)
	_ fs.NodeReadlinker = (*dnode)(nil)
	_ fs.NodeStatfser   = (*dnode)(nil)
	_ fs.NodeLinker     = (*dnode)(nil)
	_ fs.NodeMknoder    = (*dnode)(nil)
)

func (n *dnode) rel() string {
	return n.Path(n.Root())
}

func callerMay(ctx context.Context) bool {
	caller, ok := fuse.FromContext(ctx)
	return ok && caller.Uid == drive.uid
}

func modeBits(kind string) uint32 {
	switch kind {
	case "dir":
		return syscall.S_IFDIR
	case "symlink":
		return syscall.S_IFLNK
	}
	return syscall.S_IFREG
}

func fillAttr(out *fuse.Attr, r resolved) {
	out.Mode = modeBits(r.kind) | r.mode
	if r.kind == "dir" {
		out.Size = 4096
	} else {
		out.Size = uint64(r.size)
	}
	seconds, nanos := uint64(r.mtimeMs/1000), uint32((r.mtimeMs%1000)*1_000_000)
	out.Mtime, out.Mtimensec = seconds, nanos
	out.Atime, out.Atimensec = seconds, nanos
	out.Ctime, out.Ctimensec = seconds, nanos
	out.Uid, out.Gid = drive.uid, drive.gid
	out.Nlink = 1
	out.Blksize = 4096
	out.Blocks = (out.Size + 511) / 512
}

func (n *dnode) child(ctx context.Context, name string, r resolved, out *fuse.EntryOut) *fs.Inode {
	fillAttr(&out.Attr, r)
	out.SetEntryTimeout(attrFresh)
	out.SetAttrTimeout(attrFresh)
	mode := modeBits(r.kind)
	if existing := n.GetChild(name); existing != nil && existing.StableAttr().Mode == mode {
		return existing
	}
	return n.NewInode(ctx, &dnode{}, fs.StableAttr{Mode: mode})
}

func (n *dnode) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	rel := joinRel(n.rel(), name)
	r, errno := drive.resolve(rel)
	if errno != 0 {
		return nil, errno
	}
	return n.child(ctx, name, r, out), 0
}

// Getattr answers in one shape however it is asked (a path, or an open file's handle): fillAttr's, with the node's own
// inode. An open store file gives its live size, mode and time; its inode and finer times would otherwise differ from
// the path's, and a writer checking that the file it holds is the one at its path would see it change.
func (n *dnode) Getattr(ctx context.Context, fh fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	if getter, ok := fh.(fs.FileGetattrer); ok {
		if errno := getter.Getattr(ctx, out); errno == 0 {
			fillAttr(&out.Attr, resolved{
				kind:    "file",
				size:    int64(out.Size),
				mtimeMs: int64(out.Mtime)*1000 + int64(out.Mtimensec)/1_000_000,
				mode:    out.Mode & 0o7777,
			})
			out.Ino = n.StableAttr().Ino
			out.SetTimeout(attrFresh)
			return 0
		}
	}
	r, errno := drive.resolve(n.rel())
	if errno != 0 {
		return errno
	}
	fillAttr(&out.Attr, r)
	out.Ino = n.StableAttr().Ino
	out.SetTimeout(attrFresh)
	return 0
}

func (n *dnode) Setattr(ctx context.Context, fh fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	rel := n.rel()
	size, sizing := in.GetSize()
	if rel == "" || !callerMay(ctx) || !sizing {
		// Owner, mode and times: the Drive keeps none of them, so they change nothing (and the mount point's own
		// boundary check passes).
		if sizing && !callerMay(ctx) {
			return syscall.EPERM
		}
		if rel != "" && callerMay(ctx) {
			if r, errno := drive.resolve(rel); errno == 0 && r.inStore {
				if setter, ok := fh.(fs.FileSetattrer); ok {
					setter.Setattr(ctx, in, out)
				} else {
					applyStoreAttrs(drive.storePath(rel), in)
				}
			}
		}
		return n.Getattr(ctx, fh, out)
	}
	lock := drive.pathLock(rel)
	lock.Lock()
	r, errno := drive.resolve(rel)
	if errno == 0 && r.kind == "file" && !r.inStore {
		errno = drive.copyUp(rel, r.remote, rel, size == 0)
	}
	lock.Unlock()
	if errno != 0 {
		return errno
	}
	if err := os.Truncate(drive.storePath(rel), int64(size)); err != nil {
		return fs.ToErrno(err)
	}
	// Cut short (`> file` opens, then truncates), the copy no longer holds the version it came from: it replaces only a
	// version the task read here.
	drive.mu.Lock()
	if b, has := drive.j.Bases[rel]; has && int64(size) < b.Size && b.UpdatedAt != drive.read[rel] {
		b.UpdatedAt, b.Sha = drive.read[rel], ""
		drive.j.Bases[rel] = b
		drive.saveStateLocked()
	}
	drive.mu.Unlock()
	return n.Getattr(ctx, nil, out)
}

func applyStoreAttrs(target string, in *fuse.SetAttrIn) {
	if mode, ok := in.GetMode(); ok {
		syscall.Chmod(target, mode&0o7777)
	}
	atime, aok := in.GetATime()
	mtime, mok := in.GetMTime()
	if aok || mok {
		now := time.Now()
		if !aok {
			atime = now
		}
		if !mok {
			mtime = now
		}
		os.Chtimes(target, atime, mtime)
	}
}

func (n *dnode) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	rel := n.rel()
	names := map[string]uint32{}
	if entries, err := os.ReadDir(drive.storePath(rel)); err == nil {
		for _, entry := range entries {
			if rel == "" && entry.Name() == reservedRootName {
				continue
			}
			if strings.Contains(entry.Name(), ".stella-copy-") {
				continue
			}
			switch {
			case entry.IsDir():
				names[entry.Name()] = syscall.S_IFDIR
			case entry.Type()&os.ModeSymlink != 0:
				names[entry.Name()] = syscall.S_IFLNK
			case entry.Type().IsRegular():
				names[entry.Name()] = syscall.S_IFREG
			}
		}
	}
	if has, errno := drive.remoteHasDir(rel); errno != 0 {
		return nil, errno
	} else if has && !drive.removedDir(rel) {
		list, errno := drive.listRemote(rel)
		if errno != 0 {
			return nil, errno
		}
		list.mu.Lock()
		order := append([]remoteEntry(nil), list.order...)
		list.mu.Unlock()
		drive.mu.Lock()
		for _, e := range order {
			if e.Hidden {
				continue
			}
			if _, shown := names[e.Name]; shown {
				continue
			}
			child := joinRel(rel, e.Name)
			if e.Kind == "file" {
				if _, deleted := drive.j.Deletions[child]; deleted {
					continue
				}
			} else if drive.j.RemovedDirs[child] {
				continue
			}
			names[e.Name] = modeBits(e.Kind)
		}
		drive.mu.Unlock()
	}
	sorted := make([]string, 0, len(names))
	for name := range names {
		sorted = append(sorted, name)
	}
	sort.Strings(sorted)
	entries := make([]fuse.DirEntry, 0, len(sorted))
	for _, name := range sorted {
		hash := fnv.New64a()
		hash.Write([]byte(joinRel(rel, name)))
		entries = append(entries, fuse.DirEntry{Name: name, Mode: names[name], Ino: hash.Sum64() | 1})
	}
	return fs.NewListDirStream(entries), 0
}

// storeHandle is a store file opened through the view; the daemon knows it is open while it is.
type storeHandle struct {
	*fs.LoopbackFile
	ino  uint64
	once sync.Once
}

func (h *storeHandle) Release(ctx context.Context) syscall.Errno {
	h.once.Do(func() {
		drive.mu.Lock()
		drive.opens[h.ino]--
		if drive.opens[h.ino] <= 0 {
			delete(drive.opens, h.ino)
		}
		drive.mu.Unlock()
	})
	return h.LoopbackFile.Release(ctx)
}

// openStore opens the store file at rel, counted open by its inode until released; the caller holds rel's lock, so a
// settle (which takes it too) never removes a file between its check and this open.
func openStore(rel string, flags uint32, mode uint32) (fs.FileHandle, syscall.Errno) {
	fd, err := syscall.Open(drive.storePath(rel), int(flags)|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, mode)
	if err != nil {
		return nil, fs.ToErrno(err)
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		syscall.Close(fd)
		return nil, fs.ToErrno(err)
	}
	drive.mu.Lock()
	drive.opens[st.Ino]++
	drive.mu.Unlock()
	return &storeHandle{LoopbackFile: fs.NewLoopbackFileFromOS(os.NewFile(uintptr(fd), rel)), ino: st.Ino}, 0
}

// remoteHandle reads a Drive file from the cache as its download arrives.
type remoteHandle struct {
	c    *cached
	rel  string
	once sync.Once
	seen sync.Once
}

func (h *remoteHandle) Read(ctx context.Context, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	size, errno := h.c.waitFor(off + int64(len(dest)))
	if errno != 0 {
		return nil, errno
	}
	// The task has read this version: a rewrite of the file replaces it.
	h.seen.Do(func() {
		drive.mu.Lock()
		drive.read[h.rel] = h.c.version
		drive.mu.Unlock()
	})
	if off >= size {
		return fuse.ReadResultData(nil), 0
	}
	file, err := os.Open(h.c.file)
	if err != nil {
		return nil, syscall.EIO
	}
	defer file.Close()
	want := int64(len(dest))
	if off+want > size {
		want = size - off
	}
	n, err := file.ReadAt(dest[:want], off)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, syscall.EIO
	}
	return fuse.ReadResultData(dest[:n]), 0
}

func (h *remoteHandle) Release(ctx context.Context) syscall.Errno {
	h.once.Do(func() { drive.release(h.c) })
	return 0
}

const writeFlags = syscall.O_WRONLY | syscall.O_RDWR | syscall.O_TRUNC | syscall.O_APPEND

func (n *dnode) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	rel := n.rel()
	writing := flags&writeFlags != 0
	if writing && !callerMay(ctx) {
		return nil, 0, syscall.EACCES
	}
	r, errno := drive.resolve(rel)
	if errno != 0 {
		return nil, 0, errno
	}
	if r.kind == "dir" {
		return nil, 0, syscall.EISDIR
	}
	if r.inStore {
		lock := drive.pathLock(rel)
		lock.Lock()
		defer lock.Unlock()
		if r, errno = drive.resolve(rel); errno != 0 {
			return nil, 0, errno
		}
		if r.inStore {
			fh, errno := openStore(rel, flags&^syscall.O_CREAT, 0)
			return fh, 0, errno
		}
		// Settled away meanwhile: the Drive's copy shows again.
		if r.kind == "dir" {
			return nil, 0, syscall.EISDIR
		}
		if writing {
			if errno := drive.copyUp(rel, r.remote, rel, flags&syscall.O_TRUNC != 0); errno != 0 {
				return nil, 0, errno
			}
			fh, errno := openStore(rel, flags&^syscall.O_CREAT, 0)
			return fh, 0, errno
		}
		c, errno := drive.fetchCached(rel, r.remote)
		if errno != 0 {
			return nil, 0, errno
		}
		return &remoteHandle{c: c, rel: rel}, 0, 0
	}
	if writing {
		lock := drive.pathLock(rel)
		lock.Lock()
		r, errno = drive.resolve(rel)
		if errno == 0 && !r.inStore {
			errno = drive.copyUp(rel, r.remote, rel, flags&syscall.O_TRUNC != 0)
		}
		if errno == 0 {
			fh, openErr := openStore(rel, flags&^syscall.O_CREAT, 0)
			lock.Unlock()
			return fh, 0, openErr
		}
		lock.Unlock()
		return nil, 0, errno
	}
	c, errno := drive.fetchCached(rel, r.remote)
	if errno != 0 {
		return nil, 0, errno
	}
	return &remoteHandle{c: c, rel: rel}, 0, 0
}

func (n *dnode) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	if !callerMay(ctx) {
		return nil, nil, 0, syscall.EACCES
	}
	dir := n.rel()
	rel := joinRel(dir, name)
	if rel == reservedRootName || strings.Contains(name, ".stella-copy-") {
		return nil, nil, 0, syscall.EACCES
	}
	lock := drive.pathLock(rel)
	lock.Lock()
	defer lock.Unlock()
	r, errno := drive.resolve(rel)
	if errno == 0 {
		if flags&syscall.O_EXCL != 0 {
			return nil, nil, 0, syscall.EEXIST
		}
		if r.kind == "dir" {
			return nil, nil, 0, syscall.EISDIR
		}
		if !r.inStore {
			if errno := drive.copyUp(rel, r.remote, rel, flags&syscall.O_TRUNC != 0); errno != 0 {
				return nil, nil, 0, errno
			}
		}
	} else if errno != syscall.ENOENT {
		return nil, nil, 0, errno
	} else {
		if errno := drive.ensureStoreDir(dir); errno != 0 {
			return nil, nil, 0, errno
		}
		drive.mu.Lock()
		drive.overwritingLocked(rel, resolved{})
		drive.saveStateLocked()
		drive.mu.Unlock()
	}
	fh, errno := openStore(rel, flags|syscall.O_CREAT, mode)
	if errno != 0 {
		return nil, nil, 0, errno
	}
	r, errno = drive.resolve(rel)
	if errno != 0 {
		return nil, nil, 0, errno
	}
	return n.child(ctx, name, r, out), fh, 0, 0
}

func (n *dnode) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if !callerMay(ctx) {
		return nil, syscall.EACCES
	}
	dir := n.rel()
	rel := joinRel(dir, name)
	if rel == reservedRootName {
		return nil, syscall.EACCES
	}
	if _, errno := drive.resolve(rel); errno == 0 {
		return nil, syscall.EEXIST
	} else if errno != syscall.ENOENT {
		return nil, errno
	}
	if errno := drive.ensureStoreDir(dir); errno != 0 {
		return nil, errno
	}
	if err := syscall.Mkdir(drive.storePath(rel), mode&0o7777); err != nil {
		return nil, fs.ToErrno(err)
	}
	drive.ensureStoreDir(rel)
	r, errno := drive.resolve(rel)
	if errno != 0 {
		return nil, errno
	}
	return n.child(ctx, name, r, out), 0
}

func (n *dnode) Unlink(ctx context.Context, name string) syscall.Errno {
	if !callerMay(ctx) {
		return syscall.EACCES
	}
	rel := joinRel(n.rel(), name)
	lock := drive.pathLock(rel)
	lock.Lock()
	defer lock.Unlock()
	r, errno := drive.resolve(rel)
	if errno != 0 {
		return errno
	}
	if r.kind == "dir" {
		return syscall.EISDIR
	}
	if r.inStore {
		if err := syscall.Unlink(drive.storePath(rel)); err != nil {
			return fs.ToErrno(err)
		}
	}
	drive.mu.Lock()
	drive.removingLocked(rel, r)
	drive.saveStateLocked()
	drive.mu.Unlock()
	return 0
}

// emptyInView reports whether the folder rel shows nothing.
func (d *driveFS) emptyInView(rel string) (bool, syscall.Errno) {
	if entries, err := os.ReadDir(d.storePath(rel)); err == nil && len(entries) > 0 {
		return false, 0
	}
	has, errno := d.remoteHasDir(rel)
	if errno != 0 {
		return false, errno
	}
	if !has || d.removedDir(rel) {
		return true, 0
	}
	list, errno := d.listRemote(rel)
	if errno != 0 {
		return false, errno
	}
	list.mu.Lock()
	defer list.mu.Unlock()
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, e := range list.order {
		child := joinRel(rel, e.Name)
		if e.Kind == "file" {
			if _, deleted := d.j.Deletions[child]; !deleted {
				return false, 0
			}
		} else if !d.j.RemovedDirs[child] {
			// A Drive folder inside: empty only once the task removed it too.
			return false, 0
		}
	}
	return true, 0
}

func (n *dnode) Rmdir(ctx context.Context, name string) syscall.Errno {
	if !callerMay(ctx) {
		return syscall.EACCES
	}
	rel := joinRel(n.rel(), name)
	r, errno := drive.resolve(rel)
	if errno != 0 {
		return errno
	}
	if r.kind != "dir" {
		return syscall.ENOTDIR
	}
	empty, errno := drive.emptyInView(rel)
	if errno != 0 {
		return errno
	}
	if !empty {
		return syscall.ENOTEMPTY
	}
	if r.inStore {
		if err := syscall.Rmdir(drive.storePath(rel)); err != nil && err != syscall.ENOENT {
			return fs.ToErrno(err)
		}
	}
	if r.hasLive {
		drive.mu.Lock()
		drive.j.RemovedDirs[rel] = true
		drive.saveStateLocked()
		drive.mu.Unlock()
	}
	return 0
}

const renameNoReplace = 1

func (n *dnode) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	if !callerMay(ctx) {
		return syscall.EACCES
	}
	if flags&^renameNoReplace != 0 {
		return syscall.EINVAL
	}
	src := joinRel(n.rel(), name)
	dstDir := newParent.EmbeddedInode().Path(n.Root())
	dst := joinRel(dstDir, newName)
	if dst == reservedRootName || strings.Contains(newName, ".stella-copy-") {
		return syscall.EACCES
	}
	if src == dst {
		return 0
	}
	first, second := src, dst
	if second < first {
		first, second = second, first
	}
	lockA, lockB := drive.pathLock(first), drive.pathLock(second)
	lockA.Lock()
	defer lockA.Unlock()
	lockB.Lock()
	defer lockB.Unlock()
	from, errno := drive.resolve(src)
	if errno != 0 {
		return errno
	}
	to, toErrno := drive.resolve(dst)
	if toErrno != 0 && toErrno != syscall.ENOENT {
		return toErrno
	}
	exists := toErrno == 0
	if exists && flags&renameNoReplace != 0 {
		return syscall.EEXIST
	}
	if from.kind == "dir" {
		// A folder the Drive has moves file by file (mv does that when told EXDEV); one only the task made moves whole.
		if from.hasLive {
			return syscall.EXDEV
		}
		if exists {
			if to.kind != "dir" {
				return syscall.ENOTDIR
			}
			if to.hasLive {
				return syscall.EXDEV
			}
		}
		if errno := drive.ensureStoreDir(dstDir); errno != 0 {
			return errno
		}
		if err := syscall.Rename(drive.storePath(src), drive.storePath(dst)); err != nil {
			return fs.ToErrno(err)
		}
		drive.mu.Lock()
		drive.movingLocked(src, dst)
		drive.saveStateLocked()
		drive.mu.Unlock()
		return 0
	}
	if exists && to.kind == "dir" {
		return syscall.EISDIR
	}
	if errno := drive.ensureStoreDir(dstDir); errno != 0 {
		return errno
	}
	if from.inStore {
		if err := syscall.Rename(drive.storePath(src), drive.storePath(dst)); err != nil {
			return fs.ToErrno(err)
		}
	} else if errno := drive.copyUp(src, from.remote, dst, false); errno != 0 {
		return errno
	}
	drive.mu.Lock()
	drive.overwritingLocked(dst, to)
	drive.movingLocked(src, dst)
	drive.removingLocked(src, from)
	if _, deleting := drive.j.Deletions[src]; deleting {
		// The source leaves the Drive only once the destination's bytes are there.
		drive.j.Moves[src] = dst
	}
	drive.saveStateLocked()
	drive.mu.Unlock()
	return 0
}

func (n *dnode) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if !callerMay(ctx) {
		return nil, syscall.EACCES
	}
	dir := n.rel()
	rel := joinRel(dir, name)
	if rel == reservedRootName {
		return nil, syscall.EACCES
	}
	if _, errno := drive.resolve(rel); errno == 0 {
		return nil, syscall.EEXIST
	}
	if errno := drive.ensureStoreDir(dir); errno != 0 {
		return nil, errno
	}
	if err := syscall.Symlink(target, drive.storePath(rel)); err != nil {
		return nil, fs.ToErrno(err)
	}
	r, errno := drive.resolve(rel)
	if errno != 0 {
		return nil, errno
	}
	return n.child(ctx, name, r, out), 0
}

func (n *dnode) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	target, err := os.Readlink(drive.storePath(n.rel()))
	if err != nil {
		return nil, fs.ToErrno(err)
	}
	return []byte(target), 0
}

func (n *dnode) Link(ctx context.Context, target fs.InodeEmbedder, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return nil, syscall.EPERM
}

func (n *dnode) Mknod(ctx context.Context, name string, mode uint32, dev uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return nil, syscall.EPERM
}

func (n *dnode) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	var st syscall.Statfs_t
	if err := syscall.Statfs(drive.store, &st); err != nil {
		return fs.ToErrno(err)
	}
	out.FromStatfsT(&st)
	return 0
}

// ---- main ----

func runDrive(args []string) {
	flags := flag.NewFlagSet("drive", flag.ExitOnError)
	mountpoint := flags.String("mount", "/workspace/world/drive", "where the Drive shows")
	store := flags.String("store", "/workspace/.stella-drive", "the task's changes, the download cache and the journal")
	control := flags.String("control", "/run/stella-drive/control.sock", "the executor's socket")
	owner := flags.Uint("uid", 42424, "the task's user, which owns everything and alone may change it")
	group := flags.Uint("gid", 42424, "the task's group")
	runAs := flags.Uint("run-as", 42425, "the daemon's own user, which alone holds the store")
	flags.Parse(args)
	if *runAs == 0 || *runAs == *owner {
		fmt.Fprintln(os.Stderr, "the daemon needs a user of its own")
		os.Exit(1)
	}
	d := &driveFS{
		store:     filepath.Join(*store, "files"),
		cacheDir:  filepath.Join(*store, "cache"),
		statePath: filepath.Join(*store, "state.json"),
		uid:       uint32(*owner),
		gid:       uint32(*group),
		lists:     map[string]*driveListing{},
		urls:      map[string]located{},
		cache:     map[string]*cached{},
		opens:     map[uint64]int{},
		pathLocks: map[string]*sync.Mutex{},
		read:      map[string]int64{},
	}
	d.linkCond = sync.NewCond(&d.linkMu)
	d.room = sync.NewCond(&d.mu)
	d.j = journal{Bases: map[string]driveBase{}, Deletions: map[string]int64{}, RemovedDirs: map[string]bool{}, Moves: map[string]string{}}
	drive = d
	// The store is the daemon's alone: a real folder of its own user (made so by the mount script, in /workspace, which
	// only root changes), so nothing the task does reaches it.
	var st syscall.Stat_t
	if err := syscall.Lstat(*store, &st); err != nil || st.Mode&syscall.S_IFMT != syscall.S_IFDIR || st.Uid != uint32(*runAs) || st.Mode&0o077 != 0 {
		fmt.Fprintf(os.Stderr, "store %s must be a folder of uid %d, mode 0700\n", *store, *runAs)
		os.Exit(1)
	}
	os.Remove(*control)
	listener, err := net.Listen("unix", *control)
	if err != nil {
		fmt.Fprintf(os.Stderr, "control: %v\n", err)
		os.Exit(1)
	}
	os.Chmod(*control, 0o600)
	ttl := attrFresh
	root := &dnode{}
	server, err := fs.Mount(*mountpoint, root, &fs.Options{
		EntryTimeout:    &ttl,
		AttrTimeout:     &ttl,
		NegativeTimeout: &ttl,
		UID:             d.uid,
		GID:             d.gid,
		NullPermissions: true,
		// Inode numbers a JavaScript number holds exactly (go-fuse starts at 2^63), so the tools' same-file checks
		// never take two files for one.
		FirstAutomaticIno: 1 << 32,
		MountOptions: fuse.MountOptions{
			AllowOther:   true,
			FsName:       "stella-drive",
			Name:         "stella-drive",
			DirectMount:  true,
			MaxReadAhead: 1 << 20,
			Options:      []string{"default_permissions"},
		},
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "mount: %v\n", err)
		os.Exit(1)
	}
	// From here on the daemon is its own user (in the task's group, to reach /workspace): the store is set up as it.
	if err := dropPrivileges(uint32(*runAs), uint32(*runAs), d.gid); err != nil {
		fmt.Fprintf(os.Stderr, "drop privileges: %v\n", err)
		server.Unmount()
		os.Exit(1)
	}
	for _, dir := range []string{d.store, d.cacheDir} {
		if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			fmt.Fprintf(os.Stderr, "store: %v\n", err)
			server.Unmount()
			os.Exit(1)
		}
	}
	// The cache holds nothing a new daemon can trust.
	if entries, err := os.ReadDir(d.cacheDir); err == nil {
		for _, entry := range entries {
			os.Remove(filepath.Join(d.cacheDir, entry.Name()))
		}
	}
	d.mu.Lock()
	d.loadState()
	d.mu.Unlock()
	go d.serveControl(listener)
	server.Wait()
}

func dropPrivileges(uid, gid, group uint32) error {
	if err := syscall.Setgroups([]int{int(group)}); err != nil {
		return err
	}
	if err := syscall.Setresgid(int(gid), int(gid), int(gid)); err != nil {
		return err
	}
	return syscall.Setresuid(int(uid), int(uid), int(uid))
}
