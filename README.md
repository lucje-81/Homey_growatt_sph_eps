# Growatt SPH + EPS (Modbus TCP) – Homey-app

Homey Pro-app die **alleen** met een Growatt SPH-hybride omvormer (met batterij) praat via Modbus TCP.
Gebaseerd op de Growatt-code uit [biemond/solaredge.modbus](https://github.com/biemond/solaredge.modbus) van Edwin Biemond (GPL v3), uitgekleed tot enkel Growatt SPH en uitgebreid met:

1. **EPS-uitlezing** (noodstroom-/back-upuitgang)
2. **Eigen extra registers**: alleen lezen, en bruikbaar in flows

De app heeft een eigen app-id (`growatt.sph.eps`), dus hij kan naast de originele app geïnstalleerd staan.
Let op: veel Growatt-dongles/datalogger-modules aanvaarden maar één Modbus TCP-client tegelijk. Gebruik dus niet beide apps tegelijk voor dezelfde omvormer.

## Wat de app uitleest

Alles wat Edwins driver "Growatt + Battery" ook deed (PV, net, batterij, huisverbruik, prioriteit, tijdsloten, ...), plus de bediening via flows (prioriteit, export-limiet, SOC-grenzen, AC-laden, tijdsync).

### EPS (nieuw)

| Waarde op het apparaat | Register (input, FC04) | Schaal |
|---|---|---|
| Systeemmodus (tekst) | 1000 | 0 = wachten … 5/6 = normaal, 7/8 = noodstroom |
| Noodstroom actief (net weg) | 1000 = 7 of 8 | |
| EPS-vermogen (totaal) | som van L1 + L2 + L3 | W |
| EPS-vermogen L1 / L2 / L3 | 1070 / 1074 / 1078 (UINT32) | 0,1 W (VA) |
| EPS-spanning L1 / L2 / L3 | 1068 / 1072 / 1076 | 0,1 V |
| EPS-stroom L1 | 1069 | 0,1 A |
| EPS-stroom L2 / L3 | 1073 / 1077 (gedocumenteerd als "No use"; is het register 0, dan berekend als vermogen ÷ spanning) | 0,1 A |
| EPS-frequentie | 1067 | 0,01 Hz |
| EPS-belasting | 1080 | 0,1 % (documentatie zegt 1 %, gemeten op SPH 7000TL3 BH-UP: 0,1 %) |

Bron: Growatt Inverter Modbus RTU Protocol v1.24 (SPH-registers 1000–1124).
De waarden voor L2/L3 verschijnen als **Driefasenmodel (TL3)** aanstaat in de apparaatinstellingen (standaard aan).

**Belangrijk bij SPH BH-UP:** zolang het net aanwezig is, wordt de EPS-uitgang via het net gevoed (bypass).
De omvormer meet dan wel de spanning, maar frequentie, stroom, vermogen en belasting blijven 0.
Die waarden zijn alleen gevuld als de omvormer zelf noodstroom levert (net weg, systeemmodus 7/8).
Gebruik de registerscan (hieronder) om na te gaan of je model het EPS-verbruik ergens anders rapporteert.

### Flowkaarten voor EPS

- **Wanneer**: *Noodstroom werd actief (net weg)* (tag: systeemmodus), *Noodstroom beëindigd (net terug)*, *EPS-vermogen is veranderd* (tag: vermogen)
- **En**: *Noodstroom is / is niet actief*, *EPS-vermogen is / is niet hoger dan … W*
- Alle waarden zijn ook beschikbaar als apparaattag in elke flow, en worden gelogd in Insights.

## Dashboard en "is veranderd"

Twee waarden met teken, ideaal voor een wijzerplaat op een Homey-dashboard (die beweegt live mee, zonder flow):

| Waarde | Berekening |
|---|---|
| Net (+ afname / − teruglevering) | Imported from grid − Exported to grid |
| Batterij (+ laden / − ontladen) | Battery Power charge − Battery Power discharge |

Flowkaarten voor élke getalwaarde van het apparaat:
- **Wanneer** *[waarde] is veranderd*. Tags: nieuwe waarde, vorige waarde, verschil, naam.
- **En** *[waarde] is / is niet veranderd t.o.v. de vorige uitlezing*

## Thuisbatterij in Homey Energy

Voeg na de omvormer een tweede apparaat toe: **Growatt thuisbatterij**. Het verschijnt in Homey Energy als thuisbatterij (klasse `battery`, `homeBattery`).
Het haalt zijn waarden van het omvormer-apparaat (geen extra Modbus-verbinding):

| Waarde | Bron |
|---|---|
| Batterijvermogen (+ laden / − ontladen) | Battery Power charge − Battery Power discharge |
| Batterijniveau | SoC |
| Totaal geladen / ontladen (kWh) | input-registers 1058 / 1054 |
| Temperatuur, spanning | batterijtemperatuur en -spanning |

Om dubbeltelling te vermijden geeft de omvormer standaard de **PV-opbrengst** door als zonne-energie (`measure_power`) en de **totale PV-opbrengst** (PV1 + PV2) als energieteller.
De AC-uitgang van de omvormer (inclusief batterijontlading) staat apart als *AC-uitgang omvormer*.
Wil je het oorspronkelijke gedrag, kies dan in de instellingen van de omvormer bij *Zonne-energie in Homey Energy* de optie *AC-uitgang omvormer*.

## Batterij laden vanuit het net

Gebruik de kaart **Stel Batterij Eerst in voor de volgende [uren] uren met laadsnelheid [%] en max SoC [%] met AC laden [ ]**.
Die schrijft laadsnelheid, max SoC, AC laden en tijdslot 1 in één opdracht. Het tijdslot wordt berekend met de **klok van de omvormer** (holding 48/49), niet met die van Homey.
Op het apparaat zie je *Klok omvormer*: wijkt die af, voer dan de kaart *Synchroniseer omvormerklok* uit.
Gebruik deze kaart niet samen met *Stel de Prioriteit in op Batterij*: die zet tijdslot 1 op 00:00–23:59.

## Extra registers toevoegen

Open het apparaat → Instellingen → **Extra registers (alleen lezen)**. Zet één register per regel:

```
naam ; input|holding ; adres ; type ; factor ; eenheid
```

- `input` = input-register (FC04), `holding` = holding-register (FC03)
- `type`: `UINT16`, `INT16`, `UINT32`, `INT32` (32-bit = 2 registers, hoog woord eerst)
- `factor`: vermenigvuldiging, bv. `0.1` of `0,01` (aantal decimalen volgt hieruit)
- `eenheid`: optioneel (W, V, A, Hz, %, ...)
- regels die met `#` beginnen worden genegeerd

Voorbeeld:

```
EPS power factor ; input ; 1081 ; UINT16 ; 0.1 ;
IPM-temperatuur ; input ; 94 ; UINT16 ; 0.1 ; °C
```

Bij het opslaan controleert de app elke regel. Is er een fout, dan krijg je een melding (bv. *Regel 2: type moet UINT16, INT16, UINT32, INT32 zijn*) en wordt niets opgeslagen.
Elk register wordt een eigen waarde op het apparaat (met Insights). De app schrijft nooit naar deze registers.

### Flowkaarten voor extra registers

- **Wanneer**: *Waarde van [register] is veranderd*. Tags: naam, waarde, eenheid. Laat het register leeg om op elk extra register te reageren.
- **En**: *[register] is / is niet hoger dan [waarde]*, *[register] is / is niet gelijk aan [waarde]*
- De waarde zelf staat ook als apparaattag ter beschikking (bv. in een logikakaart of melding).

## Registerscan (diagnose)

Om te ontdekken in welk register een waarde zit:

1. Maak een flow met de actiekaart **Registerscan uitvoeren** (bij het Growatt-apparaat). Kies een naam (bv. `pc uit`), het bereik (`1000-1124` is het snelst, `Alle bereiken` duurt langer) en input- of holding-registers.
2. Voer de kaart uit met de knop *Test*. Zet daarna een belasting aan op de EPS-uitgang en voer de kaart opnieuw uit met de naam `pc aan`.
3. Open in de Homey-app **Instellingen → Apps → Growatt SPH + EPS → Configureren**. Kies scan A en B: de registers die veranderd zijn, worden geel gemarkeerd, met het verschil, de waarde als INT16 en als 32-bit (samen met het volgende register).
4. Klik op een rij om een regel te krijgen die je bij *Extra registers* kunt plakken. Pas daar naam, type en factor aan.

De app bewaart de laatste 6 scans. Tijdens een scan wordt de gewone polling even overgeslagen, omdat veel Growatt-dongles maar één Modbus-verbinding tegelijk aanvaarden. De scan leest alleen en schrijft niets naar de omvormer.

## Installeren op je Homey Pro

Vereist: Node.js 18+ en een Homey Pro (de app draait lokaal).

```bash
npm install -g homey
cd growatt-eps
npm install
homey login
homey app install        # installeert permanent op je Homey
# of: homey app run      # draait tijdelijk met live logging (handig om te testen)
```

Voeg daarna een apparaat toe: *Growatt SPH + batterij*. Vul het IP-adres van de Growatt-dongle/Modbus-gateway in, de poort (meestal 502) en de Modbus-ID (standaard 1).

## Bestanden

- `drivers/growatt_sph/device.ts`: polling, EPS-verwerking, extra registers, flowtriggers
- `drivers/growatt_sph/driver.ts`: flowvoorwaarden en autocomplete voor extra registers
- `drivers/growatt.ts`: registerkaart en mapping (Edwins code + EPS-registers)
- `lib/growatt-modbus.ts`: Modbus-lezen, decoderen (UINT16/INT16/UINT32/INT32), parser voor extra registers, registerscan
- `settings/index.html`: instellingenpagina om scans te vergelijken

## Licentie

GPL v3, net als het origineel. Oorspronkelijke code © Edwin Biemond en bijdragers.
Gewijzigd: alle niet-Growatt-drivers verwijderd, EPS-registers en flowkaarten toegevoegd, configureerbare extra registers en een registerscan toegevoegd.
