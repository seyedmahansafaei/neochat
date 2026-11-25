package main

import (
	"database/sql"
	"encoding/json"
	"log"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Billing for the platform's brands: a tariff (the platform default, or a brand's own), invoices
// worked out from each brand's monthly usage, issued by hand or automatically on the first of the
// month, and marked paid by the owner. A brand's admin sees its own invoices in its panel.
// Invoices live in the main site's database, so they survive a brand being deleted.

type tariff struct {
	Base          float64 `json:"base"`          // fixed monthly fee
	PerAccount    float64 `json:"perAccount"`    // per account past the free ones
	FreeAccounts  int     `json:"freeAccounts"`  // accounts included in the fixed fee
	PerStorageGB  float64 `json:"perStorageGB"`  // per GB of media kept
	PerCallMinute float64 `json:"perCallMinute"` // per minute of answered calls
}

func (t tariff) clean() tariff {
	pos := func(f float64) float64 {
		if math.IsNaN(f) || math.IsInf(f, 0) || f < 0 {
			return 0
		}
		return math.Round(f*10000) / 10000
	}
	return tariff{Base: pos(t.Base), PerAccount: pos(t.PerAccount), FreeAccounts: max(t.FreeAccounts, 0),
		PerStorageGB: pos(t.PerStorageGB), PerCallMinute: pos(t.PerCallMinute)}
}

type billingSettings struct {
	Currency  string `json:"currency"`
	Default   tariff `json:"default"`
	AutoIssue bool   `json:"autoIssue"` // issue last month's invoices on the 1st
	DueDays   int    `json:"dueDays"`
	Seller    string `json:"seller"` // the name printed at the top of an invoice
	Footer    string `json:"footer"` // how to pay, printed at the bottom
}

func (s *Server) billingCfg() billingSettings {
	b := billingSettings{Currency: "تومان", DueDays: 10}
	var raw string
	if s.rootServer().db.QueryRow(`SELECT value FROM settings WHERE key='billing'`).Scan(&raw) == nil {
		json.Unmarshal([]byte(raw), &b)
	}
	if b.DueDays <= 0 {
		b.DueDays = 10
	}
	return b
}

type invoiceLine struct {
	Kind   string  `json:"kind"` // base | accounts | storage | callMinutes
	Qty    float64 `json:"qty"`
	Unit   float64 `json:"unit"`
	Amount float64 `json:"amount"`
}

type invoice struct {
	ID       int64         `json:"id"`
	Number   string        `json:"number"`
	Slug     string        `json:"slug"`
	Name     string        `json:"name"`
	Month    string        `json:"month"`
	Currency string        `json:"currency"`
	Lines    []invoiceLine `json:"lines"`
	Total    float64       `json:"total"`
	Status   string        `json:"status"` // unpaid | paid | void
	Note     string        `json:"note"`
	IssuedAt int64         `json:"issuedAt"`
	DueAt    int64         `json:"dueAt"`
	PaidAt   int64         `json:"paidAt"`
}

func money(f float64) float64 { return math.Round(f*100) / 100 }

// priceFor is the tariff a brand pays: its own, or the platform default.
func (s *Server) priceFor(info tenantInfo) tariff {
	if info.Price != nil {
		return *info.Price
	}
	return s.billingCfg().Default
}

// computeInvoice works out one brand's bill for the month that starts at from. Accounts and
// storage are counted as they are now (when the invoice is issued); call minutes come from the
// month itself.
func (s *Server) computeInvoice(t *tenantRT, from time.Time) invoice {
	info := *t.srv.tenantInfo()
	b := s.billingCfg()
	pr := s.priceFor(info)
	m := t.srv.usage(1, from)[0]
	var accounts int64
	t.srv.db.QueryRow(`SELECT COUNT(*) FROM users WHERE is_bot=0 AND password_hash<>'!'`).Scan(&accounts)
	gb := math.Round(float64(t.srv.tenantStorageUsed())/(1<<30)*100) / 100
	inv := invoice{Slug: info.Slug, Name: info.Name, Month: m.Month, Currency: b.Currency, Status: "unpaid"}
	add := func(kind string, qty, unit float64) {
		if unit <= 0 || qty <= 0 {
			return
		}
		inv.Lines = append(inv.Lines, invoiceLine{Kind: kind, Qty: qty, Unit: unit, Amount: money(qty * unit)})
	}
	add("base", 1, pr.Base)
	add("accounts", float64(max(accounts-int64(pr.FreeAccounts), 0)), pr.PerAccount)
	add("storage", gb, pr.PerStorageGB)
	add("callMinutes", float64(m.CallMinutes), pr.PerCallMinute)
	if inv.Lines == nil {
		inv.Lines = []invoiceLine{}
	}
	for _, l := range inv.Lines {
		inv.Total += l.Amount
	}
	inv.Total = money(inv.Total)
	return inv
}

// issueInvoice saves the bill of one brand for one month. An existing unpaid bill is worked out
// again when replace is set; a paid or void one is never touched. Brands with nothing to pay get
// no invoice.
func (s *Server) issueInvoice(t *tenantRT, from time.Time, replace bool) (*invoice, error) {
	inv := s.computeInvoice(t, from)
	if inv.Total <= 0 {
		return nil, nil
	}
	db := s.rootServer().db
	var id int64
	var status string
	err := db.QueryRow(`SELECT id, status FROM invoices WHERE slug=? AND month=?`, inv.Slug, inv.Month).Scan(&id, &status)
	lines, _ := json.Marshal(inv.Lines)
	now := nowMs()
	due := now + int64(s.billingCfg().DueDays)*86400_000
	switch {
	case err == sql.ErrNoRows:
		inv.Number = "INV-" + strings.ReplaceAll(inv.Month, "-", "") + "-" + inv.Slug
		res, err := db.Exec(`INSERT INTO invoices(number, slug, name, month, currency, lines, total, status, issued_at, due_at) VALUES(?,?,?,?,?,?,?,'unpaid',?,?)`,
			inv.Number, inv.Slug, inv.Name, inv.Month, inv.Currency, string(lines), inv.Total, now, due)
		if err != nil {
			return nil, err
		}
		id, _ = res.LastInsertId()
	case err != nil:
		return nil, err
	case !replace || status != "unpaid":
		return nil, nil
	default:
		if _, err := db.Exec(`UPDATE invoices SET name=?, currency=?, lines=?, total=?, issued_at=?, due_at=? WHERE id=?`,
			inv.Name, inv.Currency, string(lines), inv.Total, now, due, id); err != nil {
			return nil, err
		}
	}
	return s.invoiceByID(id)
}

func scanInvoice(sc interface{ Scan(...any) error }) (*invoice, error) {
	var inv invoice
	var lines string
	if err := sc.Scan(&inv.ID, &inv.Number, &inv.Slug, &inv.Name, &inv.Month, &inv.Currency, &lines, &inv.Total, &inv.Status, &inv.Note, &inv.IssuedAt, &inv.DueAt, &inv.PaidAt); err != nil {
		return nil, err
	}
	json.Unmarshal([]byte(lines), &inv.Lines)
	if inv.Lines == nil {
		inv.Lines = []invoiceLine{}
	}
	return &inv, nil
}

const invoiceCols = `id, number, slug, name, month, currency, lines, total, status, note, issued_at, due_at, paid_at`

func (s *Server) invoiceByID(id int64) (*invoice, error) {
	inv, err := scanInvoice(s.rootServer().db.QueryRow(`SELECT `+invoiceCols+` FROM invoices WHERE id=?`, id))
	if err == sql.ErrNoRows {
		return nil, errNotFound
	}
	return inv, err
}

func (s *Server) listInvoices(slug, status string) ([]*invoice, error) {
	q := `SELECT ` + invoiceCols + ` FROM invoices WHERE 1=1`
	var args []any
	if slug != "" {
		q += ` AND slug=?`
		args = append(args, slug)
	}
	if status != "" {
		q += ` AND status=?`
		args = append(args, status)
	}
	rows, err := s.rootServer().db.Query(q+` ORDER BY month DESC, slug LIMIT 500`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*invoice{}
	for rows.Next() {
		inv, err := scanInvoice(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, inv)
	}
	return out, rows.Err()
}

func (p *platform) list() []*tenantRT {
	p.mu.RLock()
	list := make([]*tenantRT, 0, len(p.tenants))
	for _, t := range p.tenants {
		list = append(list, t)
	}
	p.mu.RUnlock()
	sort.Slice(list, func(i, j int) bool { return list[i].info.Slug < list[j].info.Slug })
	return list
}

// issueMonth issues the bills of every brand that existed before the month ended.
func (s *Server) issueMonth(from time.Time, replace bool) ([]*invoice, error) {
	end := from.AddDate(0, 1, 0).UnixMilli()
	out := []*invoice{}
	for _, t := range s.platform.list() {
		if t.srv.tenantInfo().Created >= end {
			continue
		}
		inv, err := s.issueInvoice(t, from, replace)
		if err != nil {
			return out, err
		}
		if inv != nil {
			out = append(out, inv)
		}
	}
	return out, nil
}

// runBilling issues last month's invoices once the month has turned, when the owner turned it on.
func (s *Server) runBilling() {
	if s.isTenant() || s.platform == nil {
		return
	}
	for s.pause(time.Hour) {
		if !s.billingCfg().AutoIssue {
			continue
		}
		from := monthStart(time.Now()).AddDate(0, -1, 0)
		if list, err := s.issueMonth(from, false); err != nil {
			log.Printf("billing: %v", err)
		} else if len(list) > 0 {
			log.Printf("billing: issued %d invoice(s) for %s", len(list), from.Format("2006-01"))
		}
	}
}

func parseMonth(v string, def time.Time) (time.Time, error) {
	if v == "" {
		return monthStart(def), nil
	}
	p, err := time.ParseInLocation("2006-01", v, time.Local)
	if err != nil {
		return time.Time{}, errf(400, "bad_request", "month must look like 2026-11")
	}
	return p, nil
}

func (s *Server) handlePlatformBilling(w http.ResponseWriter, r *http.Request, u *User) error {
	if r.Method == http.MethodPut {
		var b billingSettings
		if err := readJSON(r, &b); err != nil {
			return err
		}
		b.Currency = trimLen(strings.TrimSpace(b.Currency), 12)
		if b.Currency == "" {
			b.Currency = "تومان"
		}
		b.Default = b.Default.clean()
		b.DueDays = min(max(b.DueDays, 1), 90)
		b.Seller = trimLen(strings.TrimSpace(b.Seller), 80)
		b.Footer = trimLen(strings.TrimSpace(b.Footer), 600)
		raw, _ := json.Marshal(b)
		if _, err := s.db.Exec(`INSERT INTO settings(key,value) VALUES('billing',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, string(raw)); err != nil {
			return err
		}
		s.audit(u.ID, "billing_settings", "", b)
	}
	writeJSON(w, 200, s.billingCfg())
	return nil
}

func (s *Server) handlePlatformInvoices(w http.ResponseWriter, r *http.Request, u *User) error {
	if r.Method == http.MethodPost {
		var req struct {
			Month   string `json:"month"`
			Slug    string `json:"slug"` // empty: every brand
			Replace bool   `json:"replace"`
		}
		if err := readJSON(r, &req); err != nil {
			return err
		}
		from, err := parseMonth(req.Month, time.Now().AddDate(0, -1, 0))
		if err != nil {
			return err
		}
		var list []*invoice
		if req.Slug != "" {
			t, err := s.platform.get(req.Slug)
			if err != nil {
				return err
			}
			inv, err := s.issueInvoice(t, from, req.Replace)
			if err != nil {
				return err
			}
			if inv != nil {
				list = append(list, inv)
			}
		} else if list, err = s.issueMonth(from, req.Replace); err != nil {
			return err
		}
		s.audit(u.ID, "invoices_issue", req.Slug, req)
		writeJSON(w, 200, map[string]any{"issued": len(list), "month": from.Format("2006-01")})
		return nil
	}
	q := r.URL.Query()
	list, err := s.listInvoices(q.Get("slug"), q.Get("status"))
	if err != nil {
		return err
	}
	var unpaid float64
	for _, inv := range list {
		if inv.Status == "unpaid" {
			unpaid += inv.Total
		}
	}
	writeJSON(w, 200, map[string]any{"invoices": list, "unpaid": money(unpaid), "billing": s.billingCfg()})
	return nil
}

func (s *Server) handlePlatformInvoice(w http.ResponseWriter, r *http.Request, u *User) error {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	inv, err := s.invoiceByID(id)
	if err != nil {
		return err
	}
	var req struct {
		Status *string `json:"status"`
		Note   *string `json:"note"`
	}
	if err := readJSON(r, &req); err != nil {
		return err
	}
	if req.Status != nil {
		switch *req.Status {
		case "paid":
			if inv.Status != "paid" {
				inv.PaidAt = nowMs()
			}
		case "unpaid", "void":
			inv.PaidAt = 0
		default:
			return errf(400, "bad_request", "status must be paid, unpaid or void")
		}
		inv.Status = *req.Status
	}
	if req.Note != nil {
		inv.Note = trimLen(strings.TrimSpace(*req.Note), 300)
	}
	if _, err := s.db.Exec(`UPDATE invoices SET status=?, paid_at=?, note=? WHERE id=?`, inv.Status, inv.PaidAt, inv.Note, inv.ID); err != nil {
		return err
	}
	s.audit(u.ID, "invoice_"+inv.Status, inv.Number, nil)
	writeJSON(w, 200, inv)
	return nil
}

// handlePlatformEstimate shows what a brand would pay for the month so far.
func (s *Server) handlePlatformEstimate(w http.ResponseWriter, r *http.Request, u *User) error {
	t, err := s.platform.get(r.PathValue("slug"))
	if err != nil {
		return err
	}
	from, err := parseMonth(r.URL.Query().Get("month"), time.Now())
	if err != nil {
		return err
	}
	inv := s.computeInvoice(t, from)
	writeJSON(w, 200, map[string]any{"estimate": inv, "price": s.priceFor(*t.srv.tenantInfo()), "own": t.srv.tenantInfo().Price != nil})
	return nil
}

// handleAdminInvoices gives a brand's admin the invoices of their own brand.
func (s *Server) handleAdminInvoices(w http.ResponseWriter, r *http.Request, u *User) error {
	if !s.isTenant() {
		return errNotFound
	}
	list, err := s.listInvoices(s.tenantInfo().Slug, "")
	if err != nil {
		return err
	}
	out := list[:0]
	for _, inv := range list {
		if inv.Status != "void" {
			out = append(out, inv)
		}
	}
	b := s.billingCfg()
	writeJSON(w, 200, map[string]any{"invoices": out, "seller": b.Seller, "footer": b.Footer})
	return nil
}
