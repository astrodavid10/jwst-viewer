"""Bake real Gaia DR4 tracer stars into public/gaia-dr4-tracers.bin.

GALAXY3D_DR4_PROPOSAL.md P4: classical Cepheids (warp + spiral arms), Mira
variables (the bar), RR Lyrae (halo + Sagittarius stream) and globular
clusters, at their true 3D positions, for the always-on "what Gaia saw" layer
in 3D mode (src/galaxy-tracers.ts).

Inputs (CSV, one directory, made with the ESA Gaia archive TAP service
https://gea.esac.esa.int/tap-server/tap, sync, FORMAT=csv; queries below):

  cep.csv     SELECT c.source_id, s.ra, s.dec, s.l, s.b, s.parallax, s.parallax_error, s.ruwe,
                     c.mode_best_classification AS mode, c.pf, c.p1_o,
                     c.int_average_g AS g, c.int_average_bp AS bp, c.int_average_rp AS rp, c.metallicity
              FROM gaiadr4.vari_cepheid AS c JOIN gaiadr4.gaia_source AS s ON s.source_id = c.source_id
              WHERE c.type_best_classification = 'DCEP'
  mira_o.csv / mira_x.csv
              SELECT v.source_id, s.ra, s.dec, s.l, s.b, s.parallax, s.parallax_error, s.ruwe,
                     gaia_get_array_element(v.model_phot_frequency, 1) AS f1,
                     gaia_get_array_element(v.model_g_amplitude, 1) AS amp,
                     v.model_g_mean_mag AS g, v.model_bp_mean_mag AS bp, v.model_rp_mean_mag AS rp, v.chemical_type
              FROM gaiadr4.vari_long_period_variable AS v JOIN gaiadr4.gaia_source AS s ON s.source_id = v.source_id
              WHERE v.model_phot_num_frequencies >= 1
                AND gaia_get_array_element(v.model_g_amplitude, 1) > 1.0
                AND gaia_get_array_element(v.model_phot_frequency, 1) BETWEEN 0.001 AND 0.0125
                AND v.chemical_type = 'O'            -- mira_x.csv: (chemical_type IS NULL OR <> 'O')
  rrl.csv     SELECT r.source_id, s.ra, s.dec, s.l, s.b, s.parallax, s.parallax_error,
                     r.best_classification AS cls, r.pf, r.p1_o, r.int_average_g AS g,
                     r.g_absorption AS ag, r.metallicity
              FROM gaiadr4.vari_rrlyrae AS r JOIN gaiadr4.gaia_source AS s ON s.source_id = r.source_id
              WHERE MOD(r.source_id, 5) = 0          -- 1-in-5 subsample (~49k of 246k)
  lmc.csv / smc.csv
              SELECT s.source_id, s.ra, s.dec, s.phot_g_mean_mag AS g, s.bp_rp
              FROM gaiadr4.lmc_smc_members AS m JOIN gaiadr4.gaia_source AS s ON s.source_id = m.source_id
              WHERE m.probability_lmc > 0.9 AND MOD(m.source_id, 700) = 0
              (SMC: probability_smc > 0.95, MOD 1800; async; capped at 50k rows each)
  gc_orbits.txt  Baumgardt & Vasiliev 2021 globular-cluster table
              (https://people.smp.uq.edu.au/HolgerBaumgardt/globular/orbits_table.txt)

Distances (DR4 variability tables carry periods and mean magnitudes, not distances):
  Cepheids  Gaia-band period-Wesenheit-metallicity relation (Ripepi et al. 2022, A&A 674, A17):
            W = G - 1.90 (BP - RP);  M_W = -5.988 - 3.176 (log P_F - 1) - 0.520 [Fe/H].
            First overtones fundamentalised with P_F = P_1O / (0.716 - 0.027 log P_1O).
            [Fe/H] from the DR4 photometric metallicity when sane, else a -0.06 dex/kpc
            radial gradient (one fixed-point iteration).
  Miras     W_RP = RP - 1.3 (BP - RP) (Lebzelter et al. 2018). The period-luminosity
            relation is CALIBRATED HERE on DR4's own LMC Miras at mu_LMC = 18.477
            (Pietrzynski et al. 2019) - the same anchor the Gaia DR4 paper uses.
  RR Lyrae  M_G = 0.32 [Fe/H] + 1.11 (Muraveva et al. 2018), A_G from DR4 g_absorption.
  GCs       Catalogue distances.
Magellanic Clouds, M31 and M33 fields are removed (their own members are not Milky Way
tracers).

Output: little-endian binary
  header  'GDR4' | u16 version=1 | u16 nTypes | per type: u8 typeId, u32 count
  records int16 X, Y, Z (heliocentric galactic Cartesian, units of 10 pc;
          X toward the Galactic Centre, Y toward l = 90 deg, Z toward the NGP),
          u8 typeId, u8 brightness (0..255, for point size / alpha)
Type ids: 1 Cepheid, 2 Mira, 3 RR Lyrae, 4 globular cluster, 5 LMC member, 6 SMC member,
          7 RR Lyrae in the Sagittarius dwarf/stream.

Usage:  python tools/bake-dr4-tracers.py <csv-dir> public/gaia-dr4-tracers.bin [--png check.png --texture public/gaia-milkyway-2k.jpg]
"""
import csv
import math
import struct
import sys
from pathlib import Path

import numpy as np

R0 = 8.2  # matches src/galaxy-frame.ts (the texture's Sun-GC distance)
MU_LMC = 18.477
EXCLUDE = [  # (ra, dec, radius deg)
    (80.894, -69.756, 12.0),  # LMC
    (13.187, -72.829, 6.0),   # SMC
    (10.685, 41.269, 3.0),    # M31
    (23.462, 30.660, 1.2),    # M33
]


def fnum(v):
    try:
        x = float(v)
        return x if math.isfinite(x) else None
    except (TypeError, ValueError):
        return None


def read_csv(path):
    with open(path, newline="", encoding="utf8") as f:
        return list(csv.DictReader(f))


def ang_sep(ra1, de1, ra2, de2):
    r = math.radians
    c = (math.sin(r(de1)) * math.sin(r(de2))
         + math.cos(r(de1)) * math.cos(r(de2)) * math.cos(r(ra1 - ra2)))
    return math.degrees(math.acos(max(-1.0, min(1.0, c))))


def excluded(ra, dec):
    return any(ang_sep(ra, dec, a, d) < rad for a, d, rad in EXCLUDE)


def in_lmc(ra, dec, rad=7.0):
    return ang_sep(ra, dec, 80.894, -69.756) < rad


def helio_xyz(l_deg, b_deg, d_kpc):
    l, b = math.radians(l_deg), math.radians(b_deg)
    return (d_kpc * math.cos(b) * math.cos(l), d_kpc * math.cos(b) * math.sin(l), d_kpc * math.sin(b))


def r_gc(l_deg, b_deg, d_kpc):
    x, y, z = helio_xyz(l_deg, b_deg, d_kpc)
    return math.hypot(x - R0, y)


# ── Cepheids ───────────────────────────────────────────────────────────────────
def cepheids(rows):
    out = []
    for r in rows:
        ra, dec, l, b = (fnum(r[k]) for k in ("ra", "dec", "l", "b"))
        g, bp, rp = fnum(r["g"]), fnum(r["bp"]), fnum(r["rp"])
        if None in (ra, dec, l, b, g, bp, rp) or excluded(ra, dec):
            continue
        mode = r["mode"]
        if mode == "FUNDAMENTAL":
            p = fnum(r["pf"])
            if not p:
                continue
            pf = p
        elif mode == "FIRST_OVERTONE":
            p1 = fnum(r["p1_o"])
            if not p1:
                continue
            pf = p1 / (0.716 - 0.027 * math.log10(p1))
        else:
            continue
        w = g - 1.90 * (bp - rp)
        feh_obs = fnum(r["metallicity"])
        feh = feh_obs if feh_obs is not None and -1.5 < feh_obs < 0.8 else 0.0
        d = None
        for _ in range(2):
            mw = -5.988 - 3.176 * (math.log10(pf) - 1.0) - 0.520 * feh
            d = 10 ** ((w - mw + 5) / 5) / 1000.0
            if feh_obs is None or not (-1.5 < feh_obs < 0.8):
                feh = -0.06 * (r_gc(l, b, d) - R0)
        if not (0.1 < d < 30):
            continue
        # Cross-check against a good parallax where one exists (drop gross outliers).
        plx, eplx = fnum(r["parallax"]), fnum(r["parallax_error"])
        if plx and eplx and plx / eplx > 10 and abs(1 / plx - d) / d > 0.35:
            continue
        # Classical Cepheids are young thin-disc stars: drop anything far off the
        # (flaring, warping) disc, and the blended/misdistanced line of sight
        # straight through the bulge (|l| < 12 deg, beyond the Galactic Centre).
        x, y, z = helio_xyz(l, b, d)
        rr = math.hypot(x - R0, y)
        if abs(z) > 0.5 + 0.15 * max(0.0, rr - 9.0):
            continue
        if (l < 12 or l > 348) and d > 9.5:
            continue
        lum = min(1.0, max(0.0, (math.log10(pf) - 0.3) / 1.2))
        out.append((l, b, d, 1, lum))
    return out


# ── Miras ──────────────────────────────────────────────────────────────────────
def mira_rows(paths):
    rows = []
    for p in paths:
        for r in read_csv(p):
            if (r.get("chemical_type") or "").strip() == "C":
                continue
            ra, dec, l, b = (fnum(r[k]) for k in ("ra", "dec", "l", "b"))
            f1, bp, rp = fnum(r["f1"]), fnum(r["bp"]), fnum(r["rp"])
            amp, ruwe = fnum(r["amp"]), fnum(r["ruwe"])
            if None in (ra, dec, l, b, f1, bp, rp, amp) or f1 <= 0:
                continue
            # Classic Miras: large amplitude (semi-amplitude > 1.4 mag in G), clean astrometry.
            if amp < 1.4 or (ruwe is not None and ruwe > 1.4):
                continue
            logp = math.log10(1.0 / f1)
            w = rp - 1.3 * (bp - rp)
            rows.append(dict(ra=ra, dec=dec, l=l, b=b, logp=logp, w=w,
                             plx=fnum(r["parallax"]), eplx=fnum(r["parallax_error"])))
    return rows


def calibrate_mira_pl(rows):
    lm = [r for r in rows if in_lmc(r["ra"], r["dec"]) and 2.15 < r["logp"] < 2.65
          and not (r["plx"] and r["eplx"] and r["plx"] / r["eplx"] > 5)]
    x = np.array([r["logp"] - 2.3 for r in lm])
    y = np.array([r["w"] - MU_LMC for r in lm])
    keep = np.ones(len(x), bool)
    for _ in range(6):
        a1, a0 = np.polyfit(x[keep], y[keep], 1)
        res = y - (a0 + a1 * x)
        s = np.std(res[keep])
        keep = np.abs(res) < 2.5 * s
    print(f"Mira PL (LMC, n={keep.sum()}/{len(x)}): M_WRP = {a0:.3f} + {a1:.3f} (logP - 2.3), sigma = {s:.3f}")
    return a0, a1, s


def miras(rows, cal):
    a0, a1, _ = cal
    out = []
    for r in rows:
        if excluded(r["ra"], r["dec"]) or not (2.15 < r["logp"] < 2.65):
            continue
        m = a0 + a1 * (r["logp"] - 2.3)
        d = 10 ** ((r["w"] - m + 5) / 5) / 1000.0
        if not (0.2 < d < 25):
            continue
        out.append((r["l"], r["b"], d, 2, min(1.0, max(0.0, (r["logp"] - 2.0) / 0.7))))
    return out


# Mira distances from 2MASS K (mira_kmag.csv: source_id, ks_m, ph_qual). The
# Mira candidates' source_ids (mira_o/mira_x rows with 2.1 < log P < 2.7,
# amp > 1, not C-rich) are uploaded as a VOTable and joined on indexed keys:
#   SELECT u.source_id, t.ks_m, t.ph_qual FROM TAP_UPLOAD.mids AS u
#     JOIN gaiadr4.dr3_neighbourhood AS n ON n.source_id = u.source_id
#     JOIN gaiadr3.tmass_psc_xsc_best_neighbour AS xm ON xm.source_id = n.dr3_source_id
#     JOIN gaiadr1.tmass_original_valid AS t ON t.designation = xm.original_ext_source_id
# in 5k-ID async chunks (anonymous jobs were capped at 60 s in DR4 launch week;
# a full-table scan with the array-element filters never finishes in time).
# K-band PL is tight (~0.15-0.2 mag at random phase) and nearly extinction-free;
# slope from Whitelock, Feast & van Leeuwen 2008, zero point fitted here on
# DR4's own LMC Miras.
MIRA_K_SLOPE = -3.51


def mira_k_rows(kpath, lpv_paths):
    kmag = {}
    for r in read_csv(kpath):
        k = fnum(r["ks_m"])
        q = (r.get("ph_qual") or "UUU")
        if k is None or len(q) < 3 or q[2] not in "ABCD":
            continue
        # Several DR3 neighbours can map to one DR4 source: keep the brightest K
        # (the Mira dominates its blend in the near-IR).
        sid = r["source_id"]
        kmag[sid] = min(k, kmag.get(sid, 99.0))
    rows = []
    for p in lpv_paths:
        for r in read_csv(p):
            if (r.get("chemical_type") or "").strip() == "C" or r["source_id"] not in kmag:
                continue
            ra, dec, l, b = (fnum(r[k]) for k in ("ra", "dec", "l", "b"))
            f1, amp = fnum(r["f1"]), fnum(r["amp"])
            if None in (ra, dec, l, b, f1, amp) or f1 <= 0 or amp <= 1.0:
                continue
            rows.append(dict(ra=ra, dec=dec, l=l, b=b, logp=math.log10(1 / f1), k=kmag[r["source_id"]], amp=amp))
    return rows


def miras_k(rows):
    lm = [r for r in rows if in_lmc(r["ra"], r["dec"]) and 2.15 < r["logp"] < 2.65]
    zp = np.array([r["k"] - MU_LMC - MIRA_K_SLOPE * (r["logp"] - 2.38) for r in lm])
    keep = np.ones(len(zp), bool)
    for _ in range(6):
        c = np.median(zp[keep]); s = 1.4826 * np.median(np.abs(zp[keep] - c)); keep = np.abs(zp - c) < 2.5 * s
    a0 = float(np.mean(zp[keep])); sig = float(np.std(zp[keep]))
    print(f"Mira K PL (LMC n={keep.sum()}/{len(zp)}): M_K = {a0:.3f} {MIRA_K_SLOPE:+.2f} (logP - 2.38), sigma = {sig:.3f}")
    raw = []
    for r in rows:
        if excluded(r["ra"], r["dec"]) or not (2.15 < r["logp"] < 2.65):
            continue
        sb = max(abs(math.sin(math.radians(r["b"]))), 0.035)
        ak = min(0.35, 0.012 / sb)  # thin dust slab: A_K ~ 0.01 at the pole
        m = a0 + MIRA_K_SLOPE * (r["logp"] - 2.38)
        d = 10 ** ((r["k"] - ak - m + 5) / 5) / 1000.0
        raw.append((r["l"], r["b"], d, min(1.0, max(0.0, (r["logp"] - 2.15) / 0.5))))
    # Anchor the Milky Way Miras to the geometric Galactic Centre distance
    # (GRAVITY 2019/2021, R0 = 8.18-8.28; the app uses 8.2). With the LMC zero
    # point alone the bulge comes out ~1 kpc too far: in the low-extinction
    # windows |l| < 5, 3 < |b| < 8 the median is ~9.3 kpc, the same as in dustier
    # fields, so it is a zero-point offset (bulge vs LMC Mira populations and
    # 2MASS single-epoch photometry), not extinction. The bulge Miras sit
    # symmetrically about the GC, so their median distance in those windows is R0.
    # This is iterated with a 6-12 kpc pre-window so the foreground disc and
    # far side do not pull the median.
    win = [d for l, b, d, _ in raw
           if min(l, 360 - l) < 5 and 3 < abs(b) < 8]
    scale = 1.0
    for _ in range(5):
        sel = [d * scale for d in win if 6 < d * scale < 12]
        scale *= R0 / float(np.median(sel))
    print(f"Mira K anchor: bulge window n={len(win)}, distance scale {scale:.3f} "
          f"({5 * math.log10(scale):+.3f} mag vs LMC zero point)")
    out = []
    for l, b, d, lum in raw:
        d *= scale
        if 0.2 < d < 25:
            out.append((l, b, d, 2, lum))
    return out


# ── RR Lyrae ───────────────────────────────────────────────────────────────────
def rr_lyrae(rows):
    out = []
    for r in rows:
        ra, dec, l, b, g = (fnum(r[k]) for k in ("ra", "dec", "l", "b", "g"))
        if None in (ra, dec, l, b, g) or excluded(ra, dec):
            continue
        ag = fnum(r["ag"])
        if ag is None:
            if abs(b) < 20:
                continue
            ag = 0.1
        feh = fnum(r["metallicity"])
        if feh is None or not (-3 < feh < 0.5):
            feh = -1.5
        mg = 0.32 * feh + 1.11
        d = 10 ** ((g - ag - mg + 5) / 5) / 1000.0
        if not (0.3 < d < 130):
            continue
        out.append((l, b, d, SGR_TYPE if in_sgr_stream(l, b, d) else 3, 0.5))
    return out


# Sagittarius dwarf + stream (P8): RR Lyrae within 9 deg of the Sgr orbital
# plane (heliocentric pole at l = 273.75, b = -13.46; Majewski et al. 2003)
# and beyond 12 kpc are tagged type 7 so the renderer can tint the stream.
SGR_TYPE = 7
_SGR_POLE = None


def in_sgr_stream(l, b, d):
    global _SGR_POLE
    if _SGR_POLE is None:
        _SGR_POLE = helio_xyz(273.75, -13.46, 1.0)
    if d < 12:
        return False
    hx, hy, hz = helio_xyz(l, b, d)
    near_core = math.dist((hx, hy, hz), helio_xyz(5.57, -14.17, 26.5)) < 5.0
    if not near_core and math.hypot(hx - R0, hy, hz) < 17.0:
        return False  # inner-halo field stars that merely lie in the plane band
    x, y, z = helio_xyz(l, b, 1.0)
    px, py, pz = _SGR_POLE
    return abs(math.degrees(math.asin(max(-1.0, min(1.0, x * px + y * py + z * pz))))) < 9.0


# ── Magellanic Clouds (P8) ─────────────────────────────────────────────────────
# Members from gaiadr4.lmc_smc_members (random 1-in-N subsample by source_id).
# Gaia gives their sky positions; depth comes from each Cloud's measured
# geometry: the LMC as an inclined disc (van der Marel & Kallivayalil 2014:
# i = 34.0 deg, line-of-nodes PA = 139.1 deg; D0 = 49.59 kpc, Pietrzynski+ 2019),
# so its off-centre bar and the near (NE) / far (SW) sides fall out of the real
# star positions; the SMC as an elongated cloud (D0 = 62.4 kpc, Graczyk+ 2020)
# whose eastern Wing/Bridge side is nearer (Subramanian+ 2017; ~1 kpc/deg) with
# a ~2.5 kpc line-of-sight depth.
LMC0 = (80.894, -69.756, 49.59)
SMC0 = (13.187, -72.829, 62.4)


def tangent(ra, dec, ra0, dec0):
    """Gnomonic offsets (deg): xi east, eta north."""
    r = math.radians
    a, d, a0, d0 = r(ra), r(dec), r(ra0), r(dec0)
    cosc = math.sin(d0) * math.sin(d) + math.cos(d0) * math.cos(d) * math.cos(a - a0)
    xi = math.cos(d) * math.sin(a - a0) / cosc
    eta = (math.cos(d0) * math.sin(d) - math.sin(d0) * math.cos(d) * math.cos(a - a0)) / cosc
    return math.degrees(xi), math.degrees(eta)


def radec_to_lb(ra, dec):
    r = math.radians
    ra_gp, dec_gp, l_ncp = r(192.85948), r(27.12825), r(122.93192)
    a, d = r(ra), r(dec)
    sb = math.sin(d) * math.sin(dec_gp) + math.cos(d) * math.cos(dec_gp) * math.cos(a - ra_gp)
    b = math.asin(sb)
    y = math.cos(d) * math.sin(a - ra_gp)
    x = math.sin(d) * math.cos(dec_gp) - math.cos(d) * math.sin(dec_gp) * math.cos(a - ra_gp)
    l = l_ncp - math.atan2(y, x)
    return math.degrees(l) % 360, math.degrees(b)


MC_RADIUS_DEG = {5: 12.0, 6: 7.0}
MC_TARGET = {5: 18000, 6: 7000}


def magellanic(path, which, seed):
    rng = np.random.default_rng(seed)
    ra0, dec0, d0 = LMC0 if which == 5 else SMC0
    rows = [r for r in read_csv(path) if None not in (fnum(r["ra"]), fnum(r["dec"]), fnum(r["g"]))
            and ang_sep(fnum(r["ra"]), fnum(r["dec"]), ra0, dec0) < MC_RADIUS_DEG[which]]
    if len(rows) > MC_TARGET[which]:
        rows = [rows[i] for i in rng.choice(len(rows), MC_TARGET[which], replace=False)]
    out = []
    for r in rows:
        ra, dec, g = fnum(r["ra"]), fnum(r["dec"]), fnum(r["g"])
        xi, eta = tangent(ra, dec, ra0, dec0)
        rho = math.radians(math.hypot(xi, eta))
        phi = math.atan2(eta, xi) - math.pi / 2  # PA measured east of north
        phi = -phi
        if which == 5:
            inc, th = math.radians(34.0), math.radians(139.1)
            den = math.cos(inc) * math.cos(rho) - math.sin(inc) * math.sin(rho) * math.sin(phi - th)
            if den <= 0.2:
                continue
            d = d0 * math.cos(inc) / den + rng.normal(0, 0.35)
        else:
            d = d0 - 0.9 * xi + rng.normal(0, 2.5)
        l, b = radec_to_lb(ra, dec)
        out.append((l, b, d, which, min(1.0, max(0.0, (20.5 - g) / 5.0))))
    return out


# ── Globular clusters ──────────────────────────────────────────────────────────
def globulars(path):
    out = []
    for line in open(path, encoding="utf8"):
        if line.startswith("#") or not line.strip():
            continue
        p = line.split()
        try:
            l, b, d = float(p[3]), float(p[4]), float(p[5])
        except (ValueError, IndexError):
            continue
        out.append((l, b, d, 4, 1.0))
    return out


def write_bin(path, stars):
    types = sorted({s[3] for s in stars})
    stars = sorted(stars, key=lambda s: s[3])
    with open(path, "wb") as f:
        f.write(b"GDR4")
        f.write(struct.pack("<HH", 1, len(types)))
        for t in types:
            f.write(struct.pack("<BI", t, sum(1 for s in stars if s[3] == t)))
        for l, b, d, t, lum in stars:
            x, y, z = helio_xyz(l, b, d)
            q = [int(round(v * 100)) for v in (x, y, z)]
            if any(abs(v) > 32767 for v in q):
                continue
            f.write(struct.pack("<hhhBB", *q, t, int(round(lum * 255))))


def png_check(stars, texture, out_png):
    from PIL import Image, ImageDraw
    im = Image.open(texture).convert("RGB")
    W = im.size[0]
    d = ImageDraw.Draw(im)
    upk, s = 28 / 8.2, 1.05
    cols = {1: (0, 255, 255), 2: (255, 80, 60), 3: (255, 255, 120), 4: (255, 255, 255)}
    for l, b, dist, t, _ in stars:
        if t == 3:
            continue
        x, y, z = helio_xyz(l, b, dist)
        # galaxy-frame plane: a = Y, b_plane = R0 - X  (GC at origin, Sun at +R0)
        a, bp = y, R0 - x
        u = (1 - (a * upk / s + 64) / 128) * W
        v = (bp * upk / s + 64) / 128 * W
        d.point((u, v), fill=cols[t])
    im.save(out_png)


def main():
    src = Path(sys.argv[1])
    out = Path(sys.argv[2])
    cep = cepheids(read_csv(src / "cep.csv"))
    if (src / "mira_kmag.csv").exists():
        mir = miras_k(mira_k_rows(src / "mira_kmag.csv", [src / "mira_o.csv", src / "mira_x.csv"]))
    else:  # fallback: Gaia-only Wesenheit (noisier)
        mrows = mira_rows([src / "mira_o.csv", src / "mira_x.csv"])
        mir = miras(mrows, calibrate_mira_pl(mrows))
    rrl = rr_lyrae(read_csv(src / "rrl.csv"))
    gcs = globulars(src / "gc_orbits.txt")
    lmc = magellanic(src / "lmc.csv", 5, 1) if (src / "lmc.csv").exists() else []
    smc = magellanic(src / "smc.csv", 6, 2) if (src / "smc.csv").exists() else []
    stars = cep + mir + rrl + gcs + lmc + smc
    print(f"Cepheids {len(cep)}  Miras {len(mir)}  RR Lyrae {len(rrl)}  globulars {len(gcs)}  "
          f"LMC {len(lmc)}  SMC {len(smc)}  total {len(stars)}")
    write_bin(out, stars)
    print(f"wrote {out} ({out.stat().st_size / 1024:.0f} KB)")
    if "--png" in sys.argv:
        png = sys.argv[sys.argv.index("--png") + 1]
        tex = sys.argv[sys.argv.index("--texture") + 1]
        png_check(stars, tex, png)
        print(f"wrote {png}")


if __name__ == "__main__":
    main()
