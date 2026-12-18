---
title: Sanger og biblioteket
summary: Legg til, importer, finn, transponer og rediger sanger.
---

Hver sang i Gigboy lagres som ren **ChordPro**-tekst, så sangene dine er aldri låst inne i appen: du kan alltid laste dem ned som vanlige filer.

## Biblioteket

**Biblioteket** er alle sangene bandet ditt eier. Klikk på en sang for å åpne den. Bryteren for liste/rutenett øverst til høyre endrer hvordan sangene vises.

![Bandets bibliotek.](library)

### Søk, sorter og filtrer

- Skriv i søkefeltet for å søke i **tittel, artist, stikkord eller språk**.
- Sorteringsmenyen sorterer sangene etter navn, artist, språk eller dato lagt til.
- **Filtre** snevrer inn listen etter toneart og tempo (rolig, middels, oppadgående, raskt), og under **Har** til sanger med tabs, opptak, notater, vedlegg eller stems.

![Filtrering etter toneart og tempo.](library-filters)

## Legge til sanger

Du har fire måter å få inn en sang på:

- **Skriv den**: trykk på **Ny sang** øverst i Biblioteket og fyll ut skjemaet (se [Skrive en sang](#skrive-en-sang)).
- **Importer filer**: trykk på **Importer** øverst i Biblioteket («Importer sangfiler eller en zip-sikkerhetskopi»). Slipp inn ChordPro- eller OnSong-filer, eller en hel `.zip`-sikkerhetskopi eller en SongbookPro-sikkerhetskopi (`.sbpbackup`), så gjør Gigboy dem om. PDF-er blir også sanger, oppkalt etter filen, med PDF-en som ark (se [PDF-ark](#pdf-ark)).
- **Lim inn et ark**: lim inn et akkordark fra Ultimate Guitar, Chordify eller CifraClub i tekstfeltet, så gjør Gigboy det om til ChordPro. Akkorder skrevet i solfège (Do Re Mi) gjenkjennes også.
- **Fra Ultimate Guitar**: se [nedenfor](#fra-ultimate-guitar).

> **Tips:** Velg en liste under **Lagre i sangliste** i skjemaet, eller legg til sangen mens du ser på en sangliste, så havner den rett på plass.

## Fra Ultimate Guitar

Trykk på gitarknappen øverst i Biblioteket, eller på **Ultimate Guitar** over tekstfeltet i sangskjemaet. (Ser du dem ikke, har den som drifter Gigboy-en din, slått av søk i Ultimate Guitar. Import fra appen, nedenfor, virker fortsatt.)

- **Søk** etter en sang eller artist og velg en versjon. Listen viser typen og vurderingen til hver versjon, med de best vurderte først. Gigboy fyller inn tittel, artist, toneart, capo og akkorder. Se over dem, og lagre.
- **Lim inn en lenke** til en sang på ultimate-guitar.com i stedet, hvis du allerede har funnet den du vil ha.

**Fra Ultimate Guitar-appen på iPhone eller iPad:** åpne sangen, trykk på **Del** og velg **Arkiver i Filer**. Appen lagrer den som en fil som heter `lyrics_tmp`. Åpne sangskjemaet i Gigboy, trykk på **Importer fil** og velg den filen. Filen har ingen tittel eller artist, så de skriver du inn selv.

**Pro- og Official-versjoner** krever en Ultimate Guitar-lisens, så de vises med en lås i søket og kan ikke importeres derfra. Har du lisens, bruker du appens **Del → Arkiver i Filer** som over. Den deler det lisensen din gir deg tilgang til.

## Lese en sang

![En sang: innstillinger, verktøy og akkordarket.](song-view)

Over akkordarket har sangsiden to deler:

- **Innstillinger og verktøy**: én rad med **Toneart** og **Min capo**, en knapp for hvert [verktøy](/help/practice-tools) (stemmeapparat, tempo, notater, opptaker med mer) og **Konsert** til slutt. Navnet på hver knapp står under den, og en prikk på Notater, Opptaker eller Filer betyr at sangen allerede har noen. Tonearten er bandets, og capoen er din egen.
- **Handlinger**: legg til i en liste, oppdater fra fil, last ned, historikk, rediger og slett.

### Transponering, capo og akkordnavn

- **−** og **+** ved **Toneart** flytter alle akkordene ned eller opp en halvtone, og feltet viser tonearten du er i. Når du har flyttet den, tar **Original** under feltet deg tilbake. Tonearten er felles: alle i bandet ser sangen i den. De som bare har lesetilgang, kan ikke endre den.
- **Min capo** viser grepene du spiller med capo på det båndet: går sangen i A og du har capo på 2, ser du G. Det er din egen innstilling, den huskes på alle enheter og endrer ingenting for resten av bandet. Tabulatur beholder båndnumrene sine.
- Et **Capo-notat** ved tittelen betyr at arket er skrevet med capo på det båndet. Det er bare et notat og endrer ingen akkorder. Sett eller fjern det når du redigerer sangen. Er arket allerede skrevet som grep, lar du **Min capo** stå av.
- Trykker du på en akkord, vises diagrammet for instrumentet ditt: gitar, ukulele eller piano. Velg ditt, eller ingen, under **Sanger → Akkorddiagrammer** i [innstillingene](/help/account-and-data#innstillinger) dine.
- Akkordene skrives med bokstaver (C D E) eller som solfège (Do Re Mi), slik du velger under **Sanger → Akkordnavn** i [innstillingene](/help/account-and-data#innstillinger) dine.

## Skrive en sang

Trykk på blyanten ved tittelen, eller **Rediger** på sangsiden.

![Sangskjemaet.](song-edit)

Fyll inn tittel, artist, hvem som skrev musikken og teksten (**Musikk**, **Tekst**), språk, toneart, BPM, taktart, varighet og stikkord. Legg til en YouTube- eller Spotify-lenke for å få en liten spiller i sangens verktøylinje.

Knappene **− / +** ved tonearten setter bandets transponering for sangen: alle ser den i den tonearten, akkurat som når du flytter **Toneart** på sangsiden. Selve arket endres ikke.

![ChordPro-redigereren.](song-edit-lyrics)

Tekstfeltet bruker ChordPro: sett akkordene i hakeparenteser akkurat der de faller i teksten, som `[G]Amazing [C]grace`. Knappene over feltet hjelper deg:

- **Akkord** markerer den valgte teksten som en akkord.
- **Intro, Vers, Refreng, Bro…** setter inn delmarkører.
- **Tab** og **Slagmønster** legger til en gitartab eller et slagmønster som kan spilles av.
- **Hold** legger til `{hold: 8 bars}` på en egen linje over markørens linje, med 8-tallet markert så du kan skrive antall takter. Et hold som `{hold: 16 bars, Gitarsolo}` markerer et sted der autorullingen i konsertmodus står stille, i et antall takter (tidsberegnet etter BPM), sekunder (`{hold: 20s}`) eller til du trykker (`{hold}`). Se [Konsertmodus](/help/concert-mode).
- **Forhåndsvisning** viser hvordan sangen vil se ut, og angre/gjør om er alltid der.

Arbeidet ditt **autolagres** mens du skriver.

## PDF-ark

Et leadsheet eller noter du har fått som PDF, kan være sangens ark: sidene vises i stedet for ChordPro-arket på sangsiden, i [konsertmodus](/help/concert-mode) og når du skriver ut en settliste.

- **En ny sang fra en PDF**: importer PDF-en fra Biblioteket (se over), eller trykk på **Importer fil** i sangskjemaet og velg den. Skriv inn tittel, toneart og så videre som vanlig; ChordPro-teksten er valgfri.
- **En eksisterende sang**: åpne **Vedlegg**, legg til PDF-en og trykk på noteknappen ved siden av den. Trykk igjen for å gå tilbake til ChordPro-arket. En sang uten ChordPro viser den første PDF-en du legger til, med en gang.

Arket er det samme for hele bandet, og bare redaktører kan endre det. Sletter du PDF-en, kommer ChordPro-arket tilbake. I mørk modus vises sidene lyst på mørkt, så en hvit side ikke blender på scenen. Notatene du skriver, kan også legges på et PDF-ark.

## Redigeringshistorikk

Hver lagring tas vare på. Åpne **Historikk** på en sang for å se hvem som endret hva, sammenligne to versjoner linje for linje og gjenopprette en eldre.

## Slette og gjenopprette

Når du sletter en sang, flyttes den til **Papirkurv** i sidepanelet. Sanger, sanglister, settlister og pressekit i papirkurven kan gjenopprettes i 30 dager; etter det er de borte for godt.

## Laste ned

**Last ned** på en sang gir deg en ren ChordPro-fil. For å ta med alt på én gang, se [Kontoen din og dataene dine](/help/account-and-data).
