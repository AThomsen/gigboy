---
title: Músicas e a biblioteca
summary: Adicione, importe, encontre, transponha e edite músicas.
---

Toda música no Gigboy é guardada como texto **ChordPro** simples, então suas músicas nunca ficam presas ao app: você sempre pode baixá-las como arquivos comuns.

## A biblioteca

A **Biblioteca** reúne todas as músicas da sua banda. Clique em uma música para abri-la. A chave lista/grade no canto superior direito muda a forma como as músicas aparecem.

![A biblioteca da banda.](library)

### Buscar, ordenar e filtrar

- Digite na caixa de busca para procurar por **título, artista, tags ou idioma**.
- O menu de ordenação organiza as músicas por nome, artista, idioma ou data de inclusão.
- **Filtros** restringe a lista por tom e por andamento (lento, médio, animado, rápido), e em **Tem** a músicas com tablaturas, gravações, notas, anexos ou stems.

![Filtrando por tom e andamento.](library-filters)

## Adicionando músicas

Há quatro formas de incluir uma música:

- **Escrever**: aperte **Nova música** no topo da Biblioteca e preencha o formulário (veja [Escrevendo uma música](#escrevendo-uma-musica)).
- **Importar arquivos**: aperte **Importar** no topo da Biblioteca ("Importar arquivos de música ou um backup zip"). Solte arquivos ChordPro ou OnSong, ou um backup `.zip` inteiro ou um backup do SongbookPro (`.sbpbackup`), e o Gigboy os converte. PDFs também viram músicas, com o nome do arquivo e o PDF como cifra (veja [Partituras em PDF](#partituras-em-pdf)).
- **Colar uma cifra**: cole uma cifra do Ultimate Guitar, Chordify ou CifraClub na caixa da letra e o Gigboy a converte para ChordPro. Acordes escritos em solfejo (Dó Ré Mi) também são reconhecidos.
- **Do Ultimate Guitar**: veja [abaixo](#do-ultimate-guitar).

> **Dica:** Escolha uma lista em **Salvar na lista de músicas** no formulário, ou adicione a música enquanto estiver vendo uma lista de músicas, para já deixá-la organizada.

## Do Ultimate Guitar

Aperte o botão da guitarra no topo da Biblioteca, ou **Ultimate Guitar** acima da caixa da letra no formulário da música. (Se você não os vê, quem administra o seu Gigboy desligou a busca no Ultimate Guitar. Importar pelo app, abaixo, continua funcionando.)

- **Busque** uma música ou um artista e escolha uma versão. A lista mostra o tipo e a avaliação de cada versão, as mais bem avaliadas primeiro. O Gigboy preenche título, artista, tom, capotraste e acordes. Confira e salve.
- **Cole um link** de uma música do ultimate-guitar.com, se você já encontrou a que quer.

**Pelo app do Ultimate Guitar no iPhone ou iPad:** abra a música, aperte **Compartilhar** e escolha **Salvar em Arquivos**. O app salva como um arquivo chamado `lyrics_tmp`. No Gigboy, abra o formulário da música, aperte **Importar arquivo** e escolha esse arquivo. O arquivo não tem título nem artista, então digite-os você.

**Versões Pro e Official** precisam de uma licença do Ultimate Guitar, então aparecem na busca com um cadeado e não podem ser importadas por ali. Se você tem licença, use **Compartilhar → Salvar em Arquivos** no app, como acima. Ele compartilha o que a sua licença deixa você ver.

## Lendo uma música

![Uma música: ajustes, ferramentas e a cifra.](song-view)

Acima da cifra, a página da música tem duas partes:

- **Ajustes e ferramentas**: uma linha com **Tom** e **Meu capotraste**, um botão para cada [ferramenta](/help/practice-tools) (afinador, tempo, notas, gravador e mais) e **Show** no fim. O nome de cada botão fica embaixo dele, e um ponto em Notas, Gravador ou Arquivos indica que a música já tem algum. O tom é da banda, e o capotraste é só seu.
- **Ações**: adicionar a uma lista, atualizar a partir de um arquivo, baixar, histórico, editar e excluir.

### Transposição, capotraste e nomes dos acordes

- **−** e **+** ao lado de **Tom** descem ou sobem todos os acordes um semitom, e a caixa mostra o tom em que você está. Depois de mudar, **Original** embaixo da caixa leva você de volta. O tom é compartilhado: toda a banda vê a música nele. Quem só tem acesso de leitura não pode mudá-lo.
- **Meu capotraste** mostra as formas dos acordes que você toca com o capotraste naquela casa: com a música em Lá e o capotraste na 2, você vê Sol. Essa configuração é só sua, fica salva em todos os dispositivos e não muda nada para seus colegas. As tablaturas mantêm os números das casas.
- Uma **Nota de capotraste** junto ao título indica que a cifra foi escrita com capotraste naquela casa. É só uma nota e não muda nenhum acorde. Defina ou remova ao editar a música. Se a cifra já foi escrita com as formas, deixe **Meu capotraste** desligado.
- Tocar em um acorde mostra o diagrama dele para o seu instrumento: violão, ukulele ou piano. Escolha o seu, ou nenhum, em **Músicas → Diagramas de acordes** nas suas [preferências](/help/account-and-data#preferencias).
- Os acordes são escritos com letras (C D E) ou em solfejo (Do Re Mi), como você escolher em **Músicas → Nomes dos acordes** nas suas [preferências](/help/account-and-data#preferencias).

## Escrevendo uma música

Aperte o lápis ao lado do título, ou **Editar** na página da música.

![O formulário da música.](song-edit)

Preencha título, artista, quem fez a música e a letra (**Música**, **Letra**), idioma, tom, BPM, fórmula de compasso, duração e tags. Adicione um link do YouTube ou Spotify para ter um pequeno player na barra de ferramentas da música.

Os botões **− / +** ao lado do tom definem a transposição da banda para a música: todos a veem nesse tom, como ao mudar o **Tom** na página da música. A cifra em si não é alterada.

![O editor ChordPro.](song-edit-lyrics)

A caixa da letra usa ChordPro: coloque os acordes entre colchetes exatamente onde caem na letra, como `[G]Amazing [C]grace`. Os botões acima da caixa ajudam:

- **Acorde** marca o texto selecionado como acorde.
- **Intro, Verso, Refrão, Ponte…** inserem marcadores de seção.
- **Tablatura** e **Batida** adicionam uma tablatura ou um padrão de batida que pode ser tocado.
- **Pausa** adiciona `{hold: 8 bars}` numa linha própria acima da linha do cursor, com o 8 selecionado para você digitar o número de compassos. Uma pausa como `{hold: 16 bars, Solo de guitarra}` marca um ponto em que a rolagem automática do modo show fica parada, por um número de compassos (calculado pelo BPM), de segundos (`{hold: 20s}`) ou até você tocar (`{hold}`). Veja [Modo show](/help/concert-mode).
- **Prévia** mostra como a música vai ficar, e desfazer/refazer estão sempre à mão.

Seu trabalho é **salvo automaticamente** enquanto você digita.

## Partituras em PDF

Um lead sheet ou uma partitura que você recebeu em PDF pode ser a cifra da música: as páginas dele aparecem no lugar da cifra ChordPro, na página da música, no [modo show](/help/concert-mode) e ao imprimir um setlist.

- **Uma música nova a partir de um PDF**: importe o PDF pela Biblioteca (acima), ou aperte **Importar arquivo** no formulário da música e escolha o PDF. Preencha título, tom e o resto como de costume; a letra em ChordPro é opcional.
- **Uma música que já existe**: abra **Anexos**, adicione o PDF e aperte o botão de partitura ao lado dele. Aperte de novo para voltar à cifra ChordPro. Uma música sem ChordPro mostra na hora o primeiro PDF que você adicionar.

A cifra é a mesma para a banda toda, e só os editores podem mudá-la. Excluir o PDF traz a cifra ChordPro de volta. No modo escuro as páginas aparecem claras sobre fundo escuro, para uma página branca não ofuscar no palco. Suas notas digitadas também podem ficar sobre uma partitura em PDF.

## Histórico de edições

Cada salvamento fica guardado. Abra o **Histórico** de uma música para ver quem mudou o quê, comparar duas versões linha a linha e restaurar uma versão antiga.

## Excluindo e restaurando

Excluir uma música a move para a **Lixeira** na barra lateral. Músicas, listas de músicas, setlists e kits de imprensa na lixeira podem ser restaurados por 30 dias; depois disso, somem de vez.

## Baixando

**Baixar** em uma música entrega um arquivo ChordPro simples. Para levar tudo de uma vez, veja [Sua conta e seus dados](/help/account-and-data).
