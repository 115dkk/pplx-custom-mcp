package netx

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"

	"golang.org/x/net/idna"
)

var ErrUnsafe = errors.New("인증 정보가 없는 공개 HTTP 또는 HTTPS 주소를 입력하세요")
var reserved = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("168.63.129.16/32"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}
var global6 = netip.MustParsePrefix("2000::/3")

func public(ip netip.Addr) bool {
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" || ip.Is6() && !global6.Contains(ip) {
		return false
	}
	for _, p := range reserved {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

var numeric = regexp.MustCompile(`(?i)^(?:0x[\da-f]+|\d+)(?:\.(?:0x[\da-f]+|\d+))*$`)

func Validate(u *url.URL) error {
	if u == nil || u.User != nil || u.Opaque != "" || u.Scheme != "http" && u.Scheme != "https" {
		return ErrUnsafe
	}
	h := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if ip, e := netip.ParseAddr(h); e == nil {
		if !public(ip) {
			return ErrUnsafe
		}
		return nil
	}
	ascii, e := idna.Lookup.ToASCII(h)
	h = strings.TrimSuffix(ascii, ".")
	if e != nil || !strings.Contains(h, ".") || strings.Contains(h, "..") || numeric.MatchString(h) {
		return ErrUnsafe
	}
	for _, suffix := range []string{"localhost", "local", "internal", "home.arpa", "metadata.google", "metadata.azure.com", "instance-data.ec2"} {
		if h == suffix || strings.HasSuffix(h, "."+suffix) {
			return ErrUnsafe
		}
	}
	return nil
}

func Parse(raw string) (*url.URL, error) {
	u, e := url.Parse(raw)
	if e != nil || Validate(u) != nil {
		return nil, ErrUnsafe
	}
	return u, nil
}

func dial(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, ErrUnsafe
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	for _, ip := range ips {
		if !public(ip.Unmap()) {
			return nil, ErrUnsafe
		}
	}
	var d net.Dialer
	for _, ip := range ips {
		conn, e := d.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if e == nil {
			return conn, nil
		}
		err = e
	}
	if err == nil {
		err = ErrUnsafe
	}
	return nil, err
}

type uaKey struct{}

// Only direct connections resolve and pin targets; configured proxies may be private.
type transport struct{ direct, proxy *http.Transport }

func (t transport) RoundTrip(r *http.Request) (*http.Response, error) {
	proxy, e := http.ProxyFromEnvironment(r)
	if e != nil {
		return nil, e
	}
	if proxy != nil {
		return t.proxy.RoundTrip(r)
	}
	return t.direct.RoundTrip(r)
}

func Transport() http.RoundTripper {
	direct := http.DefaultTransport.(*http.Transport).Clone()
	direct.Proxy = nil
	direct.DialContext = dial
	proxy := http.DefaultTransport.(*http.Transport).Clone()
	proxy.GetProxyConnectHeader = func(ctx context.Context, _ *url.URL, _ string) (http.Header, error) {
		ua, _ := ctx.Value(uaKey{}).(string)
		return http.Header{"User-Agent": {ua}}, nil
	}
	return transport{direct, proxy}
}
