---
title: Sange og biblioteket
summary: Tilføj, importér, find, transponér og redigér sange.
---

Hver sang i Gigboy gemmes som ren **ChordPro**-tekst, så dine sange er aldrig låst inde i appen: du kan altid downloade dem som almindelige filer.

## Biblioteket

**Biblioteket** er alle de sange, dit band ejer. Klik på en sang for at åbne den. Skiftet mellem liste og gitter øverst til højre ændrer, hvordan sangene vises.

![Bandets bibliotek.](library)

### Søg, sortér og filtrér

- Skriv i søgefeltet for at søge i **titel, kunstner, tags eller sprog**.
- Sorteringsmenuen sorterer sangene efter navn, kunstner, sprog eller dato for tilføjelse.
- **Filtre** indsnævrer listen efter toneart og tempo (langsom, mellem, livlig, hurtig), og under **Har** til sange med tabs, optagelser, noter, vedhæftninger eller stems.

![Filtrering efter toneart og tempo.](library-filters)

## Tilføj sange

Der er fire måder at få en sang ind på:

- **Skriv den**: tryk på **Ny sang** øverst i Biblioteket, og udfyld formularen (se [Skriv en sang](#skriv-en-sang)).
- **Importér filer**: tryk på **Importér** øverst i Biblioteket ("Importér sangfiler eller en zip-sikkerhedskopi"). Slip ChordPro- eller OnSong-filer ind, eller en hel `.zip`-sikkerhedskopi eller en SongbookPro-sikkerhedskopi (`.sbpbackup`), så konverterer Gigboy dem. PDF'er bliver også til sange, opkaldt efter filen, med PDF'en som ark (se [PDF-ark](#pdf-ark)).
- **Indsæt et ark**: indsæt et akkordark fra Ultimate Guitar, Chordify eller CifraClub i tekstfeltet, så konverterer Gigboy det til ChordPro. Akkorder skrevet i solfège (Do Re Mi) genkendes også.
- **Fra Ultimate Guitar**: se [nedenfor](#fra-ultimate-guitar).

> **Tip:** Vælg en liste under **Gem i sangliste** i formularen, eller tilføj sangen, mens du ser en sangliste, så ligger den det rigtige sted med det samme.

## Fra Ultimate Guitar

Tryk på guitarknappen øverst i Biblioteket, eller på **Ultimate Guitar** over tekstfeltet i sangformularen. (Kan du ikke se dem, har den, der driver din Gigboy, slået søgning på Ultimate Guitar fra. Import fra appen, nedenfor, virker stadig.)

- **Søg** efter en sang eller kunstner, og vælg en version. Listen viser hver versions type og bedømmelse, med de bedst bedømte først. Gigboy udfylder titel, kunstner, toneart, capo og akkorder. Tjek dem, og gem.
- **Indsæt et link** til en sang på ultimate-guitar.com i stedet, hvis du allerede har fundet den, du vil have.

**Fra Ultimate Guitar-appen på iPhone eller iPad:** åbn sangen, tryk på **Del**, og vælg **Arkivér i Filer**. Appen gemmer den som en fil ved navn `lyrics_tmp`. Åbn sangformularen i Gigboy, tryk på **Importér fil**, og vælg den fil. Filen har ingen titel eller kunstner, så dem skriver du selv.

**Pro- og Official-versioner** kræver en Ultimate Guitar-licens, så de vises med en lås i søgningen og kan ikke importeres derfra. Har du en licens, så brug appens **Del → Arkivér i Filer** som ovenfor. Den deler det, din licens giver dig adgang til.

## Læs en sang

![En sang: indstillinger, værktøjer og akkordarket.](song-view)

Over akkordarket har sangsiden to dele:

- **Indstillinger og værktøjer**: én række med **Toneart** og **Min capo**, en knap for hvert [værktøj](/help/practice-tools) (stemmeapparat, tempo, noter, optager og mere) og **Koncert** til sidst. Hver knaps navn står under den, og en prik på Noter, Optager eller Filer betyder, at sangen allerede har nogle. Tonearten er bandets, og capoen er din egen.
- **Handlinger**: tilføj til en liste, opdatér fra fil, download, historik, redigér og slet.

### Transponering, capo og akkordnavne

- **−** og **+** ved **Toneart** flytter alle akkorder en halv tone ned eller op, og feltet viser tonearten, du er i. Når du har flyttet den, fører **Original** under feltet dig tilbage. Tonearten er fælles: alle i bandet ser sangen i den. Medlemmer med kun læseadgang kan ikke ændre den.
- **Min capo** viser de greb, du spiller med capo på det bånd: går sangen i A, og du har capo på 2, ser du G. Det er din egen indstilling, den huskes på alle enheder og ændrer intet for resten af bandet. Tabulatur beholder sine båndnumre.
- En **Capo-note** ved titlen betyder, at arket er skrevet med capo på det bånd. Det er kun en note og ændrer ingen akkorder. Sæt eller fjern den, når du redigerer sangen. Er arket allerede skrevet som greb, så lad **Min capo** være slået fra.
- Trykker du på en akkord, vises diagrammet for dit instrument: guitar, ukulele eller klaver. Vælg dit, eller ingen, under **Sange → Akkorddiagrammer** i dine [indstillinger](/help/account-and-data#indstillinger).
- Akkorderne skrives med bogstaver (C D E) eller som solfège (Do Re Mi), som du vælger under **Sange → Akkordnavne** i dine [indstillinger](/help/account-and-data#indstillinger).

## Skriv en sang

Tryk på blyanten ved titlen, eller **Rediger** på sangsiden.

![Sangformularen.](song-edit)

Udfyld titel, kunstner, hvem der skrev musikken og teksten (**Musik**, **Tekst**), sprog, toneart, BPM, taktart, varighed og tags. Tilføj et YouTube- eller Spotify-link for at få en lille afspiller i sangens værktøjslinje.

Knapperne **− / +** ved tonearten sætter bandets transponering for sangen: alle ser den i den toneart, ligesom når du flytter **Toneart** på sangsiden. Selve arket ændres ikke.

![ChordPro-editoren.](song-edit-lyrics)

Tekstfeltet bruger ChordPro: sæt akkorderne i firkantede parenteser lige der, hvor de falder i teksten, som `[G]Amazing [C]grace`. Knapperne over feltet hjælper dig:

- **Akkord** markerer den valgte tekst som en akkord.
- **Intro, Vers, Omkvæd, C-stykke…** indsætter afsnitsmarkører.
- **Tab** og **Slagmønster** tilføjer en guitartab eller et slagmønster, der kan afspilles.
- **Hold** tilføjer `{hold: 8 bars}` på en linje for sig selv over markørens linje, med 8-tallet markeret, så du kan skrive antallet af takter. Et hold som `{hold: 16 bars, Guitarsolo}` markerer et sted, hvor autorulningen i koncerttilstand står stille, i et antal takter (tidsberegnet efter BPM), sekunder (`{hold: 20s}`) eller indtil du trykker (`{hold}`). Se [Koncerttilstand](/help/concert-mode).
- **Forhåndsvisning** viser, hvordan sangen kommer til at se ud, og fortryd/annullér fortryd er altid ved hånden.

Dit arbejde **gemmes automatisk**, mens du skriver.

## PDF-ark

Et leadsheet eller noder, du har fået som PDF, kan være sangens ark: siderne vises i stedet for ChordPro-arket på sangsiden, i [koncerttilstand](/help/concert-mode) og når du udskriver en sætliste.

- **En ny sang fra en PDF**: importér PDF'en fra Biblioteket (se ovenfor), eller tryk på **Importér fil** i sangformularen, og vælg den. Skriv titel, toneart og så videre som sædvanlig; ChordPro-teksten er valgfri.
- **En eksisterende sang**: åbn **Vedhæftede filer**, tilføj PDF'en, og tryk på nodeknappen ved siden af den. Tryk igen for at gå tilbage til ChordPro-arket. En sang uden ChordPro viser den første PDF, du tilføjer, med det samme.

Arket er det samme for hele bandet, og kun redaktører kan ændre det. Sletter du PDF'en, kommer ChordPro-arket tilbage. I mørk tilstand vises siderne lyst på mørkt, så en hvid side ikke blænder på scenen. Dine skrevne noter kan også sættes på et PDF-ark.

## Redigeringshistorik

Hver gemning bevares. Åbn **Historik** på en sang for at se, hvem der ændrede hvad, sammenligne to versioner linje for linje og gendanne en ældre.

## Slet og gendan

Når du sletter en sang, flyttes den til **Papirkurv** i sidepanelet. Sange, sanglister, sætlister og pressekits i papirkurven kan gendannes i 30 dage; derefter er de væk for altid.

## Download

**Download** på en sang giver dig en ren ChordPro-fil. Hvis du vil have det hele på én gang, så se [Din konto og dine data](/help/account-and-data).
