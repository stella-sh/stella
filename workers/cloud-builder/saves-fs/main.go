// stella-saves-fs mounts earlier tasks' saves read-only, as they were saved: symlinks, file modes and modification
// times included. It reads them from the Worker over HTTP (an outbound intercept only the owner's own containers
// reach), a directory listing at a time and file bytes in ranges.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

const (
	freshFor  = 5 * time.Second
	blockSize = 8 << 20
)

type entry struct {
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	Mode   uint32 `json:"mode"`
	Mtime  int64  `json:"mtime"`
	Size   int64  `json:"size"`
	Target string `json:"target,omitempty"`
	// Sha names a file's content: an open file reads that version only, so a copy never mixes two saves.
	Sha string `json:"sha,omitempty"`
}

type listing struct {
	Entries []entry `json:"entries"`
	Next    string  `json:"next,omitempty"`
}

var (
	base   string
	uid    uint32
	gid    uint32
	client = &http.Client{Transport: &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 16}, Timeout: 2 * time.Minute}
)

type block struct {
	sha    string
	offset int64
	bytes  []byte
}

// handle is one open file, pinned to the version it was opened at.
type handle struct {
	sha  string
	size int64
}

type node struct {
	fs.Inode
	rel string

	mu      sync.Mutex
	ent     entry
	kids    map[string]entry
	order   []entry
	fetched time.Time
	blocks  []block
}

var (
	_ fs.NodeLookuper   = (*node)(nil)
	_ fs.NodeReaddirer  = (*node)(nil)
	_ fs.NodeGetattrer  = (*node)(nil)
	_ fs.NodeOpener     = (*node)(nil)
	_ fs.NodeReader     = (*node)(nil)
	_ fs.NodeReadlinker = (*node)(nil)
)

func join(dir, name string) string {
	if dir == "" {
		return name
	}
	return dir + "/" + name
}

func errnoFor(status int) syscall.Errno {
	if status == http.StatusNotFound {
		return syscall.ENOENT
	}
	if status == http.StatusConflict {
		return syscall.ESTALE
	}
	return syscall.EIO
}

func (n *node) list() (map[string]entry, []entry, syscall.Errno) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.kids != nil && time.Since(n.fetched) < freshFor {
		return n.kids, n.order, 0
	}
	var all []entry
	after := ""
	for {
		query := url.Values{"path": {n.rel}}
		if after != "" {
			query.Set("after", after)
		}
		response, err := client.Get(base + "/_/list?" + query.Encode())
		if err != nil {
			log.Printf("list %q: %v", n.rel, err)
			return nil, nil, syscall.EIO
		}
		if response.StatusCode != http.StatusOK {
			response.Body.Close()
			return nil, nil, errnoFor(response.StatusCode)
		}
		var page listing
		err = json.NewDecoder(response.Body).Decode(&page)
		response.Body.Close()
		if err != nil {
			return nil, nil, syscall.EIO
		}
		all = append(all, page.Entries...)
		if page.Next == "" {
			break
		}
		after = page.Next
	}
	kids := make(map[string]entry, len(all))
	for _, e := range all {
		kids[e.Name] = e
	}
	n.kids, n.order, n.fetched = kids, all, time.Now()
	return kids, all, 0
}

func typeBits(e entry) uint32 {
	switch e.Kind {
	case "dir":
		return syscall.S_IFDIR
	case "symlink":
		return syscall.S_IFLNK
	default:
		return syscall.S_IFREG
	}
}

func fill(out *fuse.Attr, e entry) {
	out.Mode = typeBits(e) | (e.Mode & 0o7777)
	switch e.Kind {
	case "symlink":
		out.Mode = syscall.S_IFLNK | 0o777
		out.Size = uint64(len(e.Target))
	case "file":
		out.Size = uint64(e.Size)
	default:
		out.Size = 4096
	}
	seconds, nanos := uint64(e.Mtime/1000), uint32((e.Mtime%1000)*1_000_000)
	out.Mtime, out.Mtimensec = seconds, nanos
	out.Atime, out.Atimensec = seconds, nanos
	out.Ctime, out.Ctimensec = seconds, nanos
	out.Uid, out.Gid = uid, gid
	out.Nlink = 1
	out.Blksize = 4096
	out.Blocks = (out.Size + 511) / 512
}

func inode(rel string, e entry) uint64 {
	hash := fnv.New64a()
	hash.Write([]byte(e.Kind + "\x00" + rel))
	return hash.Sum64() | 1
}

// current refreshes this node's entry from its parent's listing once it may be stale.
func (n *node) current() entry {
	n.mu.Lock()
	e, stale := n.ent, time.Since(n.fetched) >= freshFor && n.rel != ""
	n.mu.Unlock()
	if !stale {
		return e
	}
	name, parent := n.Parent()
	if parent == nil {
		return e
	}
	kids, _, errno := parent.Operations().(*node).list()
	if errno != 0 {
		return e
	}
	if fresh, ok := kids[name]; ok && fresh.Kind == e.Kind {
		n.mu.Lock()
		if fresh != n.ent {
			n.blocks = nil
		}
		n.ent = fresh
		if n.kids == nil {
			n.fetched = time.Now()
		}
		n.mu.Unlock()
		return fresh
	}
	return e
}

func (n *node) Getattr(ctx context.Context, fh fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	fill(&out.Attr, n.current())
	out.SetTimeout(freshFor)
	return 0
}

func (n *node) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	kids, _, errno := n.list()
	if errno != 0 {
		return nil, errno
	}
	e, ok := kids[name]
	if !ok {
		return nil, syscall.ENOENT
	}
	rel := join(n.rel, name)
	fill(&out.Attr, e)
	out.SetEntryTimeout(freshFor)
	out.SetAttrTimeout(freshFor)
	child := n.NewInode(ctx, &node{rel: rel, ent: e, fetched: time.Now()}, fs.StableAttr{Mode: typeBits(e), Ino: inode(rel, e)})
	existing := child.Operations().(*node)
	existing.mu.Lock()
	if existing.ent != e {
		existing.blocks = nil
	}
	existing.ent = e
	existing.mu.Unlock()
	return child, 0
}

func (n *node) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	_, order, errno := n.list()
	if errno != 0 {
		return nil, errno
	}
	entries := make([]fuse.DirEntry, 0, len(order))
	for _, e := range order {
		entries = append(entries, fuse.DirEntry{Name: e.Name, Mode: typeBits(e), Ino: inode(join(n.rel, e.Name), e)})
	}
	return fs.NewListDirStream(entries), 0
}

func (n *node) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	e := n.current()
	if e.Kind != "symlink" {
		return nil, syscall.EINVAL
	}
	return []byte(e.Target), 0
}

func (n *node) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	if flags&(syscall.O_WRONLY|syscall.O_RDWR|syscall.O_TRUNC|syscall.O_APPEND) != 0 {
		return nil, 0, syscall.EROFS
	}
	e := n.current()
	if e.Kind != "file" {
		return nil, 0, syscall.EISDIR
	}
	return &handle{sha: e.Sha, size: e.Size}, 0, 0
}

func (n *node) fetch(sha string, offset, size int64) ([]byte, syscall.Errno) {
	end := offset + blockSize
	if end > size {
		end = size
	}
	request, err := http.NewRequest(http.MethodGet, base+"/_/read?"+url.Values{"path": {n.rel}, "sha": {sha}}.Encode(), nil)
	if err != nil {
		return nil, syscall.EIO
	}
	request.Header.Set("range", "bytes="+strconv.FormatInt(offset, 10)+"-"+strconv.FormatInt(end-1, 10))
	response, err := client.Do(request)
	if err != nil {
		log.Printf("read %q: %v", n.rel, err)
		return nil, syscall.EIO
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusPartialContent && response.StatusCode != http.StatusOK {
		return nil, errnoFor(response.StatusCode)
	}
	bytes := make([]byte, end-offset)
	if _, err := io.ReadFull(response.Body, bytes); err != nil {
		return nil, syscall.EIO
	}
	return bytes, 0
}

func (n *node) Read(ctx context.Context, fh fs.FileHandle, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	pinned, ok := fh.(*handle)
	if !ok {
		e := n.current()
		pinned = &handle{sha: e.Sha, size: e.Size}
	}
	size := pinned.size
	if off >= size {
		return fuse.ReadResultData(nil), 0
	}
	want := int64(len(dest))
	if off+want > size {
		want = size - off
	}
	out := make([]byte, 0, want)
	for int64(len(out)) < want {
		at := off + int64(len(out))
		start := at - at%blockSize
		n.mu.Lock()
		var found []byte
		for _, b := range n.blocks {
			if b.sha == pinned.sha && b.offset == start {
				found = b.bytes
				break
			}
		}
		n.mu.Unlock()
		if found == nil {
			fetched, errno := n.fetch(pinned.sha, start, size)
			if errno != 0 {
				return nil, errno
			}
			found = fetched
			n.mu.Lock()
			n.blocks = append([]block{{sha: pinned.sha, offset: start, bytes: fetched}}, n.blocks...)
			if len(n.blocks) > 2 {
				n.blocks = n.blocks[:2]
			}
			n.mu.Unlock()
		}
		from := at - start
		if from >= int64(len(found)) {
			break
		}
		take := int64(len(found)) - from
		if rest := want - int64(len(out)); take > rest {
			take = rest
		}
		out = append(out, found[from:from+take]...)
	}
	return fuse.ReadResultData(out), 0
}

func main() {
	if len(os.Args) > 1 && (os.Args[1] == restoreProbeFlag || os.Args[1] == driveProbeFlag) {
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "drive" {
		runDrive(os.Args[2:])
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "restore" {
		runRestore(os.Args[2:])
		return
	}
	flag.StringVar(&base, "url", "http://saves.stella.internal", "where the saves are served")
	mountpoint := flag.String("mount", "/workspace/saves", "where to mount them")
	owner := flag.Uint("uid", 42424, "owner of every file")
	group := flag.Uint("gid", 42424, "group of every file")
	flag.Parse()
	uid, gid = uint32(*owner), uint32(*group)
	ttl := freshFor
	root := &node{ent: entry{Kind: "dir", Mode: 0o555, Mtime: time.Now().UnixMilli()}, fetched: time.Now()}
	server, err := fs.Mount(*mountpoint, root, &fs.Options{
		EntryTimeout: &ttl,
		AttrTimeout:  &ttl,
		UID:          uid,
		GID:          gid,
		// A saved mode of 000 stays 000 instead of becoming 0644 or 0755.
		NullPermissions: true,
		MountOptions: fuse.MountOptions{
			AllowOther:   true,
			FsName:       "stella-saves",
			Name:         "stella-saves",
			DirectMount:  true,
			MaxReadAhead: 1 << 20,
			Options:      []string{"ro", "default_permissions"},
		},
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "mount: %v\n", err)
		os.Exit(1)
	}
	server.Wait()
}
