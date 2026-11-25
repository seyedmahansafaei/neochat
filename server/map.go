package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The in-app map. Phones never talk to a map provider themselves: they ask this server for map
// tiles, and the server fetches each tile once from the provider the admin chose (OpenStreetMap
// by default, or a provider reachable from the server's network), keeps it on disk and serves it
// from there. So a map works the same for everyone, nobody's position is sent to a third party by
// their phone, and a tile that many people look at is fetched only once.

const defaultMapTiles = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"

// mapTileMaxAge: a kept tile is fetched again after this long (streets change slowly).
const mapTileMaxAge = 30 * 24 * time.Hour

// validMapTiles accepts an http(s) address with {z}, {x} and {y} in it, or "" (the map is off).
func validMapTiles(u string) bool {
	if u == "" {
		return true
	}
	return (strings.HasPrefix(u, "https://") || strings.HasPrefix(u, "http://")) &&
		strings.Contains(u, "{z}") && strings.Contains(u, "{x}") && strings.Contains(u, "{y}")
}

type tileFetcher struct {
	mu       sync.Mutex
	inflight map[string]*sync.WaitGroup
	client   *http.Client
}

var tiles = &tileFetcher{inflight: map[string]*sync.WaitGroup{}, client: &http.Client{Timeout: 12 * time.Second}}

// handleMapTile serves GET /map/{z}/{x}/{y}. It needs no sign-in (map pictures are plain <img>s),
// so it only answers real tile numbers and is limited per address.
func (s *Server) handleMapTile(w http.ResponseWriter, r *http.Request) {
	src := s.cfg().MapTiles
	if src == "" {
		http.Error(w, "the map is off on this server", http.StatusNotFound)
		return
	}
	z, ez := strconv.Atoi(r.PathValue("z"))
	x, ex := strconv.Atoi(r.PathValue("x"))
	y, ey := strconv.Atoi(strings.TrimSuffix(r.PathValue("y"), ".png"))
	if ez != nil || ex != nil || ey != nil || z < 0 || z > 19 || x < 0 || y < 0 || x >= 1<<z || y >= 1<<z {
		http.NotFound(w, r)
		return
	}
	if !s.limiter.allow("tile:"+clientIP(r), 1500, time.Minute) {
		http.Error(w, "too many map requests", http.StatusTooManyRequests)
		return
	}
	path := filepath.Join(s.rootServer().opts.DataDir, "tiles", strconv.Itoa(z), strconv.Itoa(x), strconv.Itoa(y)+".png")
	if st, err := os.Stat(path); err != nil || time.Since(st.ModTime()) > mapTileMaxAge {
		if err := tiles.fetch(r.Context(), src, z, x, y, path); err != nil {
			// An old copy is better than no map while the provider is unreachable.
			if _, statErr := os.Stat(path); statErr != nil {
				http.Error(w, "the map could not be loaded", http.StatusBadGateway)
				return
			}
		}
	}
	h := w.Header()
	h.Set("Content-Type", "image/png")
	h.Set("Cache-Control", "public, max-age=604800")
	h.Set("X-Content-Type-Options", "nosniff")
	http.ServeFile(w, r, path)
}

// fetch downloads one tile into path; requests for the same tile at the same time share one fetch.
func (t *tileFetcher) fetch(ctx context.Context, src string, z, x, y int, path string) error {
	t.mu.Lock()
	if wg := t.inflight[path]; wg != nil {
		t.mu.Unlock()
		wg.Wait()
		if _, err := os.Stat(path); err != nil {
			return err
		}
		return nil
	}
	wg := &sync.WaitGroup{}
	wg.Add(1)
	t.inflight[path] = wg
	t.mu.Unlock()
	defer func() {
		t.mu.Lock()
		delete(t.inflight, path)
		t.mu.Unlock()
		wg.Done()
	}()

	url := strings.NewReplacer("{z}", strconv.Itoa(z), "{x}", strconv.Itoa(x), "{y}", strconv.Itoa(y)).Replace(src)
	req, err := http.NewRequestWithContext(context.WithoutCancel(ctx), http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	// Tile providers ask for an identifying client name.
	req.Header.Set("User-Agent", "NeoChat/"+version+" (self-hosted messenger; map tiles cached on the server)")
	res, err := t.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || !strings.HasPrefix(res.Header.Get("Content-Type"), "image/") {
		return fmt.Errorf("map tile: %s", res.Status)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	tmp := path + ".part"
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}
	_, err = io.Copy(f, io.LimitReader(res.Body, 2<<20))
	f.Close()
	if err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}
