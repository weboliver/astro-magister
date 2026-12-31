"""Reine Aspekt- und Haus-Annotationsfunktionen für Transit-Berechnungen (COMB-09, D-09).

Die Funktionen sind rein: kein Request, kein FastAPI, keine Datenbank, kein Env- oder
Zufallszugriff. Sie arbeiten ausschließlich auf den übergebenen Planetenlisten,
Häuserlisten und Orben und sind 1:1 aus ``app/routers/transits.py`` herausgelöst, damit
``/transits`` unverändert bleibt und Phase 67 dieselbe Logik wiederverwenden kann.
"""
import logging

from app.services.astro_env import ORB_MATRIX, Chart, aspclass, planclass
from app.static.aspect_names import get_aspect_english_by_index

logger = logging.getLogger(__name__)


def copy_house_slots(natal, transit):
    """Kopiert die eigenen Hausfelder in die Kreuz-Slots beider Eintragslisten.

    Natal-Planeten erhalten ``house_at_natal*``, Transit-Planeten
    ``house_at_transit*``. Ein Fehler setzt die drei Felder auf ``None`` (D-09).
    """
    for p in natal:
        try:
            p['house_at_natal_index'] = p.get('house_index')
            p['house_at_natal'] = p.get('house')
            p['house_at_natal_degree'] = p.get('house_degree')
        except Exception as e:
            logger.debug(f"Failed to set natal house fields: {e}")
            p['house_at_natal_index'] = None
            p['house_at_natal'] = None
            p['house_at_natal_degree'] = None

    for p in transit:
        try:
            p['house_at_transit_index'] = p.get('house_index')
            p['house_at_transit'] = p.get('house')
            p['house_at_transit_degree'] = p.get('house_degree')
        except Exception as e:
            logger.debug(f"Failed to set transit house fields: {e}")
            p['house_at_transit_index'] = None
            p['house_at_transit'] = None
            p['house_at_transit_degree'] = None


def annotate_natal_planets_with_transit_houses(natal, transit_houses):
    """Annotiert Natal-Planeten mit ihrem Haus im Transit-Chart (``house_at_transit*``)."""
    try:
        th_chart = Chart()
        th_chart.houses = list(transit_houses)
        for p in natal:
            try:
                plon = p.get('longitude')
                hidx = th_chart.which_house(plon)
                hlab = th_chart.house_label(hidx)
                cusp = th_chart.houses[hidx]
                deg_from_cusp = (plon - cusp) % 360.0
                if deg_from_cusp < 0:
                    deg_from_cusp += 360.0
                di = int(deg_from_cusp)
                mi = int((deg_from_cusp - di) * 60)
                p['house_at_transit_index'] = hidx
                p['house_at_transit'] = hlab
                p['house_at_transit_degree'] = f"{di:02d}\u00b0 {mi:02d}\u2032"
            except Exception as e:
                logger.debug(f"Failed to calculate transit house: {e}")
                p['house_at_transit_index'] = None
                p['house_at_transit'] = None
                p['house_at_transit_degree'] = None
    except Exception as e:
        logger.debug(f"Failed to set transit house fields: {e}")


def annotate_transit_planets_with_natal_houses(transit, natal_houses):
    """Annotiert Transit-Planeten mit ihrem Haus im Natal-Chart (``house_at_natal*``).

    Die Gültigkeitsprüfung und mögliche Neuberechnung von ``natal_houses`` bleibt im
    Router; diese Funktion erwartet die fertige Häuserliste.
    """
    try:
        nh_chart = Chart()
        nh_chart.houses = list(natal_houses)
        for p in transit:
            plon = p.get('longitude')
            hidx = None
            try:
                hidx = nh_chart.which_house(plon)
            except Exception as e:
                logger.debug(f"Failed to get natal house: {e}")
                hidx = None

            if hidx is None or not (0 <= hidx < len(nh_chart.houses)):
                p['house_at_natal_index'] = None
                p['house_at_natal'] = None
                p['house_at_natal_degree'] = None
                continue

            cusp = nh_chart.houses[hidx]
            if cusp is None:
                p['house_at_natal_index'] = None
                p['house_at_natal'] = None
                p['house_at_natal_degree'] = None
                continue

            deg_from_cusp = (plon - cusp) % 360.0
            if deg_from_cusp < 0:
                deg_from_cusp += 360.0
            di = int(deg_from_cusp)
            mi = int((deg_from_cusp - di) * 60)
            p['house_at_natal_index'] = hidx
            p['house_at_natal'] = nh_chart.house_label(hidx)
            p['house_at_natal_degree'] = f"{di:02d}\u00b0 {mi:02d}\u2032"
    except Exception:
        pass


def compute_transit_aspects(transit, natal, transit_orbs, filterplanets):
    """Berechnet die Transit-Aspekte 1:1 wie bisher in ``/transits``.

    ``filterplanets`` filtert nur die Transit-Planeten (nicht die Radix-Liste);
    die Rückgabe ist die geordnete Liste der Aspekt-Dicts, bei einem Fehler ``[]``.
    """
    aspects = []
    # build filter sets (names lowercased and numeric ids) if requested
    filter_names = set()
    filter_ids = set()
    try:
        if filterplanets:
            for item in filterplanets:
                if item is None:
                    continue
                sval = str(item)
                # try numeric id
                try:
                    filter_ids.add(int(sval))
                except Exception:
                    filter_names.add(sval.lower())
    except Exception:
        filter_names = set()
        filter_ids = set()
    try:
        for ti, tplan in enumerate(transit):
            tlon = tplan.get('longitude')
            tname = tplan.get('planet_name')
            # check filter: if provided, skip transit planets not listed
            if filterplanets:
                allowed = False
                try:
                    if isinstance(tplan.get('planet_id'), int) and tplan.get('planet_id') in filter_ids:
                        allowed = True
                except Exception:
                    pass
                try:
                    if tname and tname.lower() in filter_names:
                        allowed = True
                except Exception:
                    pass
                if not allowed:
                    continue
            for ni, nplan in enumerate(natal):
                nlon = nplan.get('longitude')
                nname = nplan.get('planet_name')
                sep = abs(tlon - nlon)
                if sep > 180.0:
                    sep = 360.0 - sep
                nsig = int(sep // 30)
                orb = sep - nsig * 30
                if orb > 20.0:
                    nsig += 1
                    orb = 30.0 - orb
                aidx = nsig % 12
                label = get_aspect_english_by_index(aidx)

                # determine planclass indices for both planets using planet_id
                t_pid = tplan.get('planet_id')
                pc1 = planclass[t_pid] if isinstance(t_pid, int) and t_pid < len(planclass) else 0
                acl = aspclass[aidx] if aidx < len(aspclass) else 0
                orb1 = None
                orb2 = None
                gw = False
                within = False
                f1 = None
                f2 = None
                if orb <= 9.0:
                    if pc1 < len(ORB_MATRIX) and acl < len(ORB_MATRIX[pc1]):
                        orb1 = ORB_MATRIX[pc1][acl]
                    if ti < len(transit_orbs):
                        orb2 = transit_orbs[ti]
                    if orb2 and orb <= orb2:
                        if orb1 and orb1 > 0:
                            f1 = orb / orb1
                        if orb2 > 0:
                            f2 = orb / orb2
                        within = f2 is not None and f2 <= 1.0
                        aspects.append({
                            'transit_index': ti,
                            'transit_name': tname,
                            'p1': ti,
                            'p1_name': tname,
                            'transit_sign_index': tplan.get('sign_index'),
                            'transit_sign': tplan.get('sign'),
                            'transit_house_index': tplan.get('house_index'),
                            'transit_house': tplan.get('house'),
                            'transit_house_degree': tplan.get('house_degree'),
                            'natal_index': ni,
                            'natal_name': nname,
                            'p2': ni,
                            'p2_name': nname,
                            'natal_sign_index': nplan.get('sign_index'),
                            'natal_sign': nplan.get('sign'),
                            'natal_house_index': nplan.get('house_index'),
                            'natal_house': nplan.get('house'),
                            'natal_house_degree': nplan.get('house_degree'),
                            'aspect': label,
                            'separation': round(sep, 4),
                            'orb': round(orb, 4),
                            'f1': f1,
                            'f2': f2,
                            'gw': gw,
                            'within_orb': within,
                        })
    except Exception:
        aspects = []
    return aspects
