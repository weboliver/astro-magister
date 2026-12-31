"""Query-freier Access-Formatter für das Uvicorn-Zugriffsprotokoll.

Wird in ``docker/uvicorn-log-config.json`` als Formatter ``access`` eingebunden.
Er kürzt den in ``record.args`` übergebenen Pfad am ersten ``?`` ab, damit
Query-Strings und damit mögliche Tokens oder Personendaten nicht im Docker-Log
der API landen. Formatiert wird auf einer flachen Kopie des ``LogRecord``, damit
andere Handler denselben Datensatz unverändert sehen und ``record.args``
unangetastet bleibt.
"""

from copy import copy
import logging

from uvicorn.logging import AccessFormatter


class QueryFreeAccessFormatter(AccessFormatter):
    """Access-Formatter, der den Request-Pfad vor dem ersten ``?`` abschneidet."""

    def format(self, record: logging.LogRecord) -> str:
        kopie = copy(record)
        if isinstance(kopie.args, tuple) and len(kopie.args) >= 3:
            argumente = list(kopie.args)
            argumente[2] = str(argumente[2]).split("?", 1)[0]
            kopie.args = tuple(argumente)
        return super().format(kopie)
