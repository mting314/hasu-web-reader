# Missing archive data

What's missing from the Fes×LIVE / With×MEETS archive: motion recordings, stream video, thumbnails and pieces of recordings, as of 2026-12-10. It covers all 398 archives in the game's archive list (`get_archive_list`, live types 1 and 2).

Generated from `.inspect-tmp/llll-alfa/chocoie/archive.json` (the archive list as served by `assets.chocoie.com/archive`), `public/data/live_index.json`, the game API's archive details (`data-inspect/mega-metadata/archives/`), a listing of `gs://hasu-web-reader-assets/archive/hls/` and the exported lives' `index.json` `gaps`. Dates are JST.

## Summary

| | Count |
| --- | ---: |
| Archives | 398 |
| With a motion recording (ALST or MRS) | 165 |
| In the 3D viewer | 104 |
| Recording exists but not exported yet (MRS With×MEETS) | 61 |
| **No motion recording**, ALST era (2025-05-29 on) | 27 |
| **No motion recording**, MRS era (2023-10 to 2025-05) | 141 |
| **No motion recording**, before 2023-10 (no recording system we know of) | 65 |
| Recordings with missing segments | 5 |
| **No stream video** | 1 |
| **No thumbnail** (stand-in frames from the video) | 2 |

## Where we looked

- **`assets.chocoie.com`** (Localify's replay source): its archive list links every recording it hosts (89 ALST, 76 MRS). Re-fetched on 2026-12-09: identical to our copy (same 398 archives, no link changes). It hosts motion only, no stream video.
- **ChocoLZS's blog** ([ALST structure analysis](https://chocolzs.github.io/en/blog/acgn/linklike/motion-capture-als/struct-analyze)) is a write-up of the format by the same community. Its recordings come from the author's recorder ([`linkura-cli`](https://github.com/ChocoLZS/linkura-cli)), the source of the chocoie copies. It lists no recordings beyond them.
- **The MEGA community dump** (`Assets/archive/`): stream video for nearly every archive, and only one motion recording (Bloom Garden Party).
- **The game API's archive details**: they say nothing about recordings. The ALST-era streams without one have the same venue, costume ids, chapters and `unixtime_live_rec_started` as the streams around them, so they were ordinary 3D streams and the game most likely recorded them.
- **Guessing the URL** isn't possible: an ALST folder is `<JST start time>-<session uuid>`, and the uuid isn't the archive id (0 of 89 match).

To fill a gap, someone needs a capture of the stream's ALST/MRS recording (`/archive/alst/<folder>/…` or `/archive/mrs/…`).

## No motion recording: ALST era (27)

The streams after ALST motion recording started (2025-05-29) that have no recording on chocoie. The three Fes×ReC entries are screenings, not concerts, so they may never have had 3D motion.

| Date | Type | Title | Members | Video |
| --- | --- | --- | --- | --- |
| 2026-03-09 | With×MEETS | 思い出をいっぱい残そう！ | Ginko, Kosuzu, Hime, Kaho, Sayaka, Rurino | yes |
| 2026-03-07 | With×MEETS | 見せびらかしの会。 | Ceras, Izumi, Ginko, Kosuzu, Hime | yes |
| 2026-03-05 | With×MEETS | 三連華で見納めの会！ | Kaho, Sayaka, Rurino | yes |
| 2026-02-19 | With×MEETS | 伝えたいことがあるんだ！ | Kaho | yes |
| 2026-02-05 | With×MEETS | 瑠璃乃ちゃんこのあとなんて言う？ | Hime, Kaho, Sayaka | yes |
| 2026-01-21 | Fes×LIVE | 103-105th Fes×ReC：LIVE ～Road to Bloom～ CHAPTER:Beyond (screening) | Ceras, Izumi, Ginko, Kosuzu, Hime, Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2026-01-14 | With×MEETS | 村野さやか生誕祭 ~18歳編~ | Kosuzu, Kaho, Sayaka, Rurino | yes |
| 2025-12-25 | With×MEETS | クリスマスプレゼントのお届けです | Ceras, Izumi, Ginko, Kosuzu, Hime, Kaho, Sayaka, Rurino | yes |
| 2025-12-22 | With×MEETS | カラオケ蓮ノ空 DOLLCHESTRA編！ | Kosuzu, Sayaka | yes |
| 2025-12-08 | With×MEETS | ファッションショーを開催します | Ceras, Izumi, Kaho | yes |
| 2025-11-29 | With×MEETS | さやかちゃんこのあとなんて言う？ | Kosuzu, Kaho, Rurino | yes |
| 2025-11-17 | With×MEETS | インタビューしてきちゃいました〜 | Ginko, Kosuzu, Hime | yes |
| 2025-11-06 | With×MEETS | 蓮ノ空あるある | Izumi, Ginko, Sayaka | yes |
| 2025-10-23 | With×MEETS | 一問一答です | Sayaka | yes |
| 2025-10-18 | With×MEETS | いっぱい踊っちゃおう！吟子&瑠璃乃バージョン！ | Ginko, Rurino | yes |
| 2025-10-13 | With×MEETS | セラスちゃんこのあとなんて言う？ | Izumi, Ginko, Kaho | yes |
| 2025-10-05 | Fes×LIVE | Fes×ReC：LIVE Bloom Days Extra Day.2 (screening) | Ceras, Izumi, Ginko, Kosuzu, Hime, Kaho, Sayaka, Rurino | yes |
| 2025-10-04 | Fes×LIVE | Fes×ReC：LIVE Bloom Days Extra Day.1 (screening) | Ceras, Izumi, Ginko, Kosuzu, Hime, Kaho, Sayaka, Rurino | yes |
| 2025-09-24 | With×MEETS | 安養寺姫芽生誕祭 ~17歳編~ | Izumi, Ginko, Kosuzu, Hime, Rurino | **no** |
| 2025-09-13 | With×MEETS | おえかきあんようじだよ | Hime | yes |
| 2025-09-01 | With×MEETS | 大沢瑠璃乃生誕祭 ~18歳編~ | Hime, Kaho, Sayaka, Rurino | yes |
| 2025-08-13 | With×MEETS | 三連華の日常。 | Kaho, Sayaka, Rurino | yes |
| 2025-08-02 | With×MEETS | このあと花帆ちゃんなんて言う？ | Ceras, Ginko, Sayaka, Rurino | yes |
| 2025-07-10 | With×MEETS | 戦慄！蓮ノ空怪談2！ | Ceras, Kosuzu, Kaho, Rurino | yes |
| 2025-07-05 | With×MEETS | おえかきかちまちです！ | Kosuzu | yes |
| 2025-06-21 | With×MEETS | なりきり上手はどっち！？ | Kaho, Sayaka | yes |
| 2025-06-12 | With×MEETS | このあと姫芽ちゃんなんて言う？ | Ginko, Kosuzu, Rurino | yes |

## No motion recording: MRS era, 2023-10 to 2025-05 (141)

Before ALST the game used Monobit MRS. The surviving MRS recordings are mostly community captures, so most With×MEETS from this period have none. All 15 Fes×LIVE concerts from this period have one.

| Date | Type | Title | Members | Video |
| --- | --- | --- | --- | --- |
| 2025-05-26 | With×MEETS | カラオケ蓮ノ空！リベンジ編！ | Kaho, Sayaka, Rurino | yes |
| 2025-05-24 | With×MEETS | 1%を目指せ！アンケート対決！ | Hime, Rurino | yes |
| 2025-05-22 | With×MEETS | 日野下花帆生誕祭 ~18歳編~ | Ginko, Kaho, Sayaka, Rurino | yes |
| 2025-05-08 | With×MEETS | とある日常風景 | Ginko, Kosuzu | yes |
| 2025-04-10 | With×MEETS | 緊急！105期新入生紹介配信！ | Ceras, Izumi, Ginko, Kosuzu, Hime, Kaho, Sayaka, Rurino | yes |
| 2025-03-27 | With×MEETS | 乙宗 梢、最後のWith×MEETSです | Kozue | yes |
| 2025-03-06 | With×MEETS | 見納めの会 | Kozue, Tsuzuri, Megumi | yes |
| 2025-02-24 | With×MEETS | 村野さやかのラジオ 第12回 | Sayaka | yes |
| 2025-02-13 | With×MEETS | 乙宗 梢「部長」について。 | Tsuzuri, Megumi | yes |
| 2024-12-25 | With×MEETS | 北陸大会の結果をお知らせします | Ginko, Kosuzu, Hime, Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-12-18 | With×MEETS | 藤島 慈生誕祭 ~18歳編~ | Hime, Rurino, Megumi | yes |
| 2024-12-05 | With×MEETS | 発見どうぶつ公園にチャレンジです！ | Kosuzu, Hime, Kaho | yes |
| 2024-12-02 | With×MEETS | いろいろなハロめぐを見せちゃうよ | Megumi | yes |
| 2024-11-17 | With×MEETS | 夕霧綴理生誕祭 ~18歳編~ | Kosuzu, Sayaka, Tsuzuri | yes |
| 2024-11-11 | With×MEETS | カラオケしちゃお！パート2！ | Kaho, Rurino | yes |
| 2024-11-09 | With×MEETS | このあと綴理はなんて言う？ | Kozue, Megumi | yes |
| 2024-10-31 | With×MEETS | AUTUMN LINKED CARNIVAL 振り返り配信 | Ginko, Kosuzu, Hime | yes |
| 2024-10-26 | With×MEETS | AUTUMN LINKED CARNIVAL 意気込み配信 | Kosuzu, Sayaka, Tsuzuri | yes |
| 2024-10-24 | With×MEETS | お話ししませんか？ | Ginko | yes |
| 2024-10-20 | With×MEETS | 百生吟子生誕祭 ~16歳編~ | Ginko, Kaho, Kozue | yes |
| 2024-10-19 | With×MEETS | 楽しく駄弁っちゃお～ | Hime | yes |
| 2024-10-17 | With×MEETS | 難読漢字テスト！ | Kaho | yes |
| 2024-10-14 | With×MEETS | みなさんとお話ししたいです！ | Kosuzu | yes |
| 2024-10-12 | With×MEETS | 藤島慈プロデュース配信です | Kozue | yes |
| 2024-10-10 | With×MEETS | 突然ですがクイズです | Sayaka, Tsuzuri | yes |
| 2024-10-07 | With×MEETS | みんなに決めてもらっちゃおう！ | Kaho, Kozue | yes |
| 2024-10-05 | With×MEETS | 吟子ちゃんを借りちゃうよ☆ | Ginko, Megumi | yes |
| 2024-10-03 | With×MEETS | 1年生ズからのお知らせ！ | Ginko, Kosuzu, Hime | yes |
| 2024-09-30 | With×MEETS | 眼鏡の日がやってきた！ | Kozue, Tsuzuri, Megumi | yes |
| 2024-09-26 | With×MEETS | カラオケしちゃお♪ | Kaho, Sayaka | yes |
| 2024-09-23 | With×MEETS | 安養寺姫芽生誕祭 ~16歳編~ | Hime, Rurino, Megumi | yes |
| 2024-09-21 | With×MEETS | 村野さやかのラジオ 第10回 | Kosuzu, Sayaka | yes |
| 2024-09-19 | With×MEETS | もう一度、梢先輩に「気品」を学ぼう！ | Kosuzu, Rurino, Kozue | yes |
| 2024-09-16 | With×MEETS | 家族へ感謝を・・・！ | Ginko, Kosuzu | yes |
| 2024-09-14 | With×MEETS | 三人で！だらだら配信！ | Hime, Kaho, Tsuzuri | yes |
| 2024-09-09 | With×MEETS | 星のお話。 | Kozue | yes |
| 2024-09-07 | With×MEETS | 続。ジェスチャークイズ | Tsuzuri | yes |
| 2024-09-05 | With×MEETS | 吟子と姫芽の雑談回だよ～ | Ginko, Hime | yes |
| 2024-09-02 | With×MEETS | 大沢瑠璃乃生誕祭 ~17歳編~ | Hime, Rurino, Megumi | yes |
| 2024-08-26 | With×MEETS | 映画撮影、こんな感じでした！ | Ginko, Kosuzu, Sayaka, Tsuzuri | yes |
| 2024-08-22 | With×MEETS | 村野さやかさん、いつもありがとう。 | Kosuzu, Tsuzuri | yes |
| 2024-08-19 | With×MEETS | 出動！るりちゃんを調査隊！ | Hime, Megumi | yes |
| 2024-08-17 | With×MEETS | 映画談義しようよ！ | Ginko, Kaho | yes |
| 2024-08-15 | With×MEETS | あのラジオが帰ってきた！？ | Ginko, Kosuzu, Hime, Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-08-12 | With×MEETS | アニメ談義しよっ☆ | Hime, Rurino, Megumi | yes |
| 2024-08-10 | With×MEETS | 恐怖！蓮ノ空怪談！ | Kosuzu, Kaho, Rurino | yes |
| 2024-08-08 | With×MEETS | 蓮ノ空の伝統について。 | Ginko, Kozue | yes |
| 2024-08-05 | With×MEETS | めぐ党さんへの挑戦状！ | Megumi | yes |
| 2024-08-03 | With×MEETS | TWINKLE STAR FESTIVAL!! 振り返り配信 | Kaho, Sayaka, Rurino | yes |
| 2024-07-29 | With×MEETS | TWINKLE STAR FESTIVAL!! 直前配信 | Ginko, Kaho, Kozue | yes |
| 2024-07-27 | With×MEETS | 夏休みの予定を立てよう | Ginko, Kosuzu, Hime | yes |
| 2024-07-25 | With×MEETS | 蓮ノ空女学院の真実！？ | Kozue, Tsuzuri, Megumi | yes |
| 2024-07-22 | With×MEETS | 練習配信にチャレンジします！ | Kosuzu, Hime | yes |
| 2024-07-20 | With×MEETS | 村野さやかのラジオ 第9回 | Ginko, Sayaka | yes |
| 2024-07-18 | With×MEETS | たまには雑談など。2 | Kozue | yes |
| 2024-07-13 | With×MEETS | 大沢瑠璃乃 1周年〜！ | Rurino | yes |
| 2024-07-11 | With×MEETS | めぐちゃんのお悩み相談室♡ | Megumi | yes |
| 2024-07-08 | With×MEETS | みんなでセリフ読み。 | Kosuzu, Sayaka, Tsuzuri | yes |
| 2024-07-06 | With×MEETS | 七夕、何をお願いする？ | Kaho | yes |
| 2024-07-04 | With×MEETS | めぐとつづです | Tsuzuri, Megumi | yes |
| 2024-07-01 | With×MEETS | 撫子祭お疲れ様でした！ | Kaho, Sayaka, Rurino | yes |
| 2024-06-29 | With×MEETS | ENTERTAINMENT | Kosuzu, Sayaka, Tsuzuri | yes |
| 2024-06-27 | With×MEETS | みらくらラジオ、With×MEETSヴァージョン！ | Hime, Rurino, Megumi | yes |
| 2024-06-24 | With×MEETS | 綴理先輩にお伺いします | Ginko, Tsuzuri | yes |
| 2024-06-22 | With×MEETS | 小鈴ちゃんをさらってきたよー！ | Kosuzu, Megumi | yes |
| 2024-06-20 | With×MEETS | 勝負だよ、さやかちゃん！ | Kaho, Sayaka | yes |
| 2024-06-17 | With×MEETS | ルリのろうどく配信！ | Rurino | yes |
| 2024-06-15 | With×MEETS | 乙宗 梢生誕祭 ~18歳編~ | Ginko, Kaho, Kozue | yes |
| 2024-06-13 | With×MEETS | こずとボクのASMR | Kozue, Tsuzuri | yes |
| 2024-06-10 | With×MEETS | もしもみんながﾌｧﾝﾀｼﾞｰの世界にいたら…その2！ | Kaho | yes |
| 2024-06-08 | With×MEETS | 村野さやかのラジオ 第8回 | Sayaka | yes |
| 2024-06-06 | With×MEETS | 安養寺姫芽の個人配信〜 | Hime | yes |
| 2024-06-03 | With×MEETS | 徒町の個人配信です！ | Kosuzu | yes |
| 2024-06-01 | With×MEETS | 百生吟子 個人配信 | Ginko | yes |
| 2024-05-30 | With×MEETS | 修学旅行の思い出トーク！ | Kozue, Tsuzuri, Megumi | yes |
| 2024-05-27 | With×MEETS | みらくらぱーく！(3人のすがた) | Hime, Rurino, Megumi | yes |
| 2024-05-25 | With×MEETS | 小鈴さんも交えてお話ししましょう | Kosuzu, Sayaka, Tsuzuri | yes |
| 2024-05-22 | With×MEETS | 日野下花帆生誕祭 ~17歳編~ | Ginko, Kaho, Kozue | yes |
| 2024-05-13 | With×MEETS | 朗読を二人でします | Sayaka, Kozue | yes |
| 2024-05-11 | With×MEETS | なかよくなろ〜 | Ginko, Kosuzu, Hime | yes |
| 2024-05-09 | With×MEETS | めぐちゃん必殺ASMRのコーナー！ | Megumi | yes |
| 2024-05-06 | With×MEETS | 今日は全員敬語禁止ね〜！ | Kaho, Sayaka, Rurino | yes |
| 2024-05-04 | With×MEETS | 魔法の布が存在するみたい・・・ | Tsuzuri | yes |
| 2024-04-25 | With×MEETS | 小鈴さんをインタビューします | Kosuzu, Sayaka | yes |
| 2024-04-24 | With×MEETS | 姫芽ちゃんにインタビューだ！ | Hime, Rurino | yes |
| 2024-04-18 | With×MEETS | 蓮ノ空104期生の会！ | Ginko, Kosuzu, Hime | yes |
| 2024-04-13 | With×MEETS | 私たちの新しい仲間です | Ginko, Kosuzu, Hime, Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-04-11 | With×MEETS | 蓮ノ空3年生の会 | Kozue, Tsuzuri, Megumi | yes |
| 2024-04-08 | With×MEETS | 入学1年記念雑談！ | Kaho, Sayaka | yes |
| 2024-04-06 | With×MEETS | みらぱだって練習してるし！ | Rurino, Megumi | yes |
| 2024-04-04 | With×MEETS | 進級したよ！ | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-04-01 | With×MEETS | ここ最近の様子をお伝えするぜ | Kaho, Sayaka, Rurino | yes |
| 2024-03-25 | With×MEETS | 3月度Fes×LIVE直前配信 | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-03-23 | With×MEETS | 日野下花帆と振り返るWith×MEETS | Kaho | yes |
| 2024-03-21 | With×MEETS | 村野さやかと振り返るWith×MEETS | Sayaka | yes |
| 2024-03-18 | With×MEETS | 大沢瑠璃乃と振り返るWith×MEETS | Rurino | yes |
| 2024-03-16 | With×MEETS | 夕霧綴理と振り返るWith×MEETS | Tsuzuri | yes |
| 2024-03-13 | With×MEETS | 藤島 慈と振り返るWith×MEETS | Megumi | yes |
| 2024-03-06 | With×MEETS | 乙宗 梢と振り返るWith×MEETS | Kozue | yes |
| 2024-03-04 | With×MEETS | ただいまスリーズブーケ！ | Kaho, Kozue | yes |
| 2024-02-25 | With×MEETS | 2月度Fes×LIVE直前配信 | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-02-24 | With×MEETS | 大好きみらくらぱーく！ | Rurino, Megumi | yes |
| 2024-02-19 | With×MEETS | ひさびさ、ドルケストラ。 | Sayaka, Tsuzuri | yes |
| 2024-02-17 | With×MEETS | 練習をします | Sayaka | yes |
| 2024-02-15 | With×MEETS | 合体ジェスチャークイズ！ | Rurino, Tsuzuri | yes |
| 2024-02-12 | With×MEETS | 花帆と慈のオールナイト蓮ノ空 | Kaho, Megumi | yes |
| 2024-02-10 | With×MEETS | お弁当のご相談です | Sayaka, Kozue | yes |
| 2024-02-08 | With×MEETS | ゆるゆる配信だよ | Rurino, Tsuzuri | yes |
| 2024-02-05 | With×MEETS | かほめぐ撮影会！ | Kaho, Megumi | yes |
| 2024-02-03 | With×MEETS | 1月度Fes×LIVE振り返り配信 | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-01-29 | With×MEETS | 1月度Fes×LIVE直前配信 | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-01-27 | With×MEETS | 蓮ノ空メンバー"夢"調査！ | Rurino | yes |
| 2024-01-24 | With×MEETS | 遅すぎクリスマス | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-01-20 | With×MEETS | こず、あそぼ。 | Kozue, Tsuzuri | yes |
| 2024-01-18 | With×MEETS | みらくらぱーく！の日常ってこんなカンジ | Rurino, Megumi | yes |
| 2024-01-15 | With×MEETS | 村野さやかのラジオ 第７回 | Kaho, Sayaka | yes |
| 2024-01-13 | With×MEETS | 村野さやか生誕祭 | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2024-01-11 | With×MEETS | あけましておめでとうございます | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2023-12-20 | With×MEETS | 藤島 慈 生誕祭！！ | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2023-12-16 | With×MEETS | 蓮ノ空を紹介させてください | Kozue | yes |
| 2023-12-13 | With×MEETS | ハロめぐちゃんねる年末スペシャル！ | Megumi | yes |
| 2023-12-11 | With×MEETS | 完全ノープラン雑談！ | Kaho | yes |
| 2023-12-07 | With×MEETS | 梢先輩に「気品」を学ぼう！ | Rurino, Kozue | yes |
| 2023-12-04 | With×MEETS | もしもみんながファンタジーの世界にいたら… | Kaho | yes |
| 2023-12-02 | With×MEETS | 村野さやかのラジオ 第６回 | Sayaka, Rurino | yes |
| 2023-11-27 | With×MEETS | 11月度Fes×LIVE直前配信 | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2023-11-23 | With×MEETS | かほとめぐです♡ | Kaho, Megumi | yes |
| 2023-11-13 | With×MEETS | 何か拾った。 | Rurino, Tsuzuri | yes |
| 2023-11-11 | With×MEETS | 英語禁止ゲ〜〜〜ム！！だ！！ | Rurino, Megumi | yes |
| 2023-11-09 | With×MEETS | そういえば半年経ちましたね | Sayaka | yes |
| 2023-11-06 | With×MEETS | おたよりいっぱい読んじゃうぞ！ | Kaho | yes |
| 2023-11-04 | With×MEETS | 梢！トークしよ | Kozue, Megumi | yes |
| 2023-10-26 | With×MEETS | 竜胆祭直前配信 | Kozue, Tsuzuri, Megumi | yes |
| 2023-10-25 | With×MEETS | みらくら綴理ぱーくだ！ | Rurino, Tsuzuri, Megumi | yes |
| 2023-10-15 | With×MEETS | 後輩のベストショットを持ってこ〜い！ | Kozue, Tsuzuri, Megumi | yes |
| 2023-10-14 | With×MEETS | 今日はオフ！雑談しようぜい | Rurino | yes |
| 2023-10-12 | With×MEETS | 村野さやかのラジオ 第５回 | Sayaka, Megumi | yes |
| 2023-10-09 | With×MEETS | 妄想の秋・・・！？ | Kaho, Sayaka, Rurino | yes |
| 2023-10-07 | With×MEETS | カメラを、持ってみる。 | Tsuzuri | yes |
| 2023-10-05 | With×MEETS | お話ししよ～ | Megumi | yes |
| 2023-10-02 | With×MEETS | ふたりでセリフ読み。 | Sayaka, Tsuzuri | yes |

## No motion recording: before 2023-10 (65)

No recording of any kind is known for this period, including the six 2023-05 to 09 Fes×LIVE concerts.

| Date | Type | Title | Members | Video |
| --- | --- | --- | --- | --- |
| 2023-09-30 | With×MEETS | 9月度Fes×LIVE振り返り配信 | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2023-09-28 | Fes×LIVE | 103期9月度Fes×LIVE | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2023-09-27 | With×MEETS | 9月度Fes×LIVE直前配信 | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2023-09-24 | With×MEETS | 勝負だよ、瑠璃乃ちゃん！ | Kaho, Rurino | yes |
| 2023-09-23 | With×MEETS | たまには雑談など。 | Kozue | yes |
| 2023-09-18 | With×MEETS | だるまさんローリング | Tsuzuri | yes |
| 2023-09-16 | With×MEETS | 温泉旅館特別配信：DOLLCHESTRA | Sayaka, Tsuzuri | yes |
| 2023-09-16 | With×MEETS | 温泉旅館特別配信：スリーズブーケ | Kaho, Kozue | yes |
| 2023-09-11 | With×MEETS | 蓮ノ空２年生の会 | Kozue, Tsuzuri, Megumi | yes |
| 2023-09-09 | With×MEETS | 村野さやかのラジオ 第４回 | Sayaka, Kozue | yes |
| 2023-09-07 | With×MEETS | 本のお話がした〜い！ | Kaho | yes |
| 2023-09-04 | With×MEETS | スクールアイドルクラブ改革委員会。 | Megumi | yes |
| 2023-09-02 | With×MEETS | みらくらぱーく！配信！！！！！！ | Rurino, Megumi | yes |
| 2023-08-31 | With×MEETS | 大沢 瑠璃乃生誕祭！ | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2023-08-30 | Fes×LIVE | 103期8月度Fes×LIVE | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2023-08-28 | With×MEETS | 藤島 慈、スクールアイドルに復帰します！ | Kaho, Sayaka, Rurino, Kozue, Tsuzuri, Megumi | yes |
| 2023-08-24 | With×MEETS | ちょっと聞いてほしい話！ | Rurino | yes |
| 2023-08-21 | With×MEETS | 梢センパイの意外な趣味・・・？ | Kaho, Kozue | yes |
| 2023-08-19 | With×MEETS | 誰が一番猫語を理解できるの？ | Kaho, Sayaka, Rurino | yes |
| 2023-08-17 | With×MEETS | 朗読をしたいと思います。 | Kozue | yes |
| 2023-08-16 | With×MEETS | 村野さやかのラジオ 第３回 | Sayaka, Tsuzuri | yes |
| 2023-08-12 | With×MEETS | 合宿ラジオ | Sayaka, Rurino, Kozue, Tsuzuri | yes |
| 2023-07-31 | Fes×LIVE | 103期7月度Fes×LIVE | Kaho, Sayaka, Rurino, Kozue, Tsuzuri | yes |
| 2023-07-28 | With×MEETS | 7月度Fes×LIVE直前配信 | Kaho, Sayaka, Rurino, Kozue, Tsuzuri | yes |
| 2023-07-27 | With×MEETS | 大沢瑠璃乃の個人配信だ！ | Rurino | yes |
| 2023-07-24 | With×MEETS | 蓮ノ空１年生の会！ | Kaho, Sayaka | yes |
| 2023-07-22 | With×MEETS | スクールアイドルクラブからご報告です。 | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-07-17 | With×MEETS | ボクも雑談してみたい。 | Tsuzuri | yes |
| 2023-07-15 | With×MEETS | 蓮ノ空の配信に出たい人がいるらしい…!? | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-07-13 | With×MEETS | ７月度 部活動報告 | Kozue | yes |
| 2023-07-08 | With×MEETS | もうすぐ１学期が終わりますね | Sayaka | yes |
| 2023-07-06 | With×MEETS | 蓮ノ空２年生の会 | Kozue, Tsuzuri | yes |
| 2023-07-03 | With×MEETS | パジャマでお話しよう！ | Kaho | yes |
| 2023-07-01 | With×MEETS | 撫子祭ありがとう配信！ | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-06-29 | Fes×LIVE | 103期6月度Fes×LIVE | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-06-26 | With×MEETS | 撫子祭直前配信 | Sayaka, Kozue, Tsuzuri | yes |
| 2023-06-22 | With×MEETS | 撫子祭まであと少し！DOLLCHESTRA配信 | Sayaka, Tsuzuri | yes |
| 2023-06-19 | With×MEETS | 村野さやかのラジオ 第２回 | Sayaka | yes |
| 2023-06-17 | With×MEETS | 部活動報告 | Kozue | yes |
| 2023-06-15 | With×MEETS | 乙宗 梢生誕祭 | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-06-12 | With×MEETS | ジェスチャークイズ | Tsuzuri | yes |
| 2023-06-10 | With×MEETS | 入学して２ヶ月経ちました | Kaho, Sayaka | yes |
| 2023-06-08 | With×MEETS | 蓮ノ空の魅力を語りたい！ | Kaho | yes |
| 2023-06-05 | With×MEETS | 衣替えということは・・・？ | Kaho, Sayaka | yes |
| 2023-06-03 | With×MEETS | 村野さやかのラジオ | Sayaka | yes |
| 2023-06-01 | With×MEETS | 5月度Fes×LIVEありがとう配信！ | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-05-31 | Fes×LIVE | 103期5月度Fes×LIVE | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-05-29 | With×MEETS | 5月度Fes×LIVE直前配信 | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-05-27 | With×MEETS | DOLLCHESTRA、練習します | Sayaka, Tsuzuri | yes |
| 2023-05-25 | With×MEETS | スリーズブーケ、Fesに向かってがんばるよ | Kaho | yes |
| 2023-05-22 | With×MEETS | 日野下 花帆生誕祭！ | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-05-21 | With×MEETS | 中間テスト終了！念願のだらだら配信！ | Kaho, Tsuzuri | yes |
| 2023-05-15 | With×MEETS | 中間テスト前にみんなに会いたい配信！ | Kaho, Kozue | yes |
| 2023-05-13 | With×MEETS | お悩み相談室 | Kozue | yes |
| 2023-05-11 | With×MEETS | もうすぐ中間試験です | Sayaka | yes |
| 2023-05-08 | With×MEETS | あそぼ。 | Tsuzuri | yes |
| 2023-05-06 | With×MEETS | 入学一ヶ月記念雑談！ | Kaho | yes |
| 2023-05-04 | With×MEETS | 4月度Fes×LIVEありがとう配信！ | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-05-01 | Fes×LIVE | 103期4月度Fes×LIVE | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-04-29 | With×MEETS | 4月度Fes×LIVE直前配信 | Kaho, Sayaka, Kozue, Tsuzuri | yes |
| 2023-04-27 | With×MEETS | 個人配信に挑戦します。 | Kaho, Sayaka | yes |
| 2023-04-23 | With×MEETS | 日野下花帆の個人配信！ | Kaho | yes |
| 2023-04-22 | With×MEETS | 綴理先輩を紹介させてください | Sayaka, Tsuzuri | yes |
| 2023-04-20 | With×MEETS | 梢センパイを紹介します！ | Kaho, Kozue | yes |
| 2023-04-17 | With×MEETS | 新入生紹介配信 | Kaho, Sayaka, Kozue, Tsuzuri | yes |

## Recordings with missing segments (5)

Exported lives whose recording on chocoie lacks segments. The viewer shows these as red gaps on the timeline.

| Date | Title | Viewer id | Missing |
| --- | --- | --- | --- |
| 2026-02-14 | 日野下図書館の時間だよ♪ | `wm-20260214` | 10 s (35:39–35:49) |
| 2025-12-29 | 三連華でまったり振り返り配信 | `wm-20251229` | 10 s (22:59–23:09) |
| 2025-10-09 | いっぱい踊っちゃおう！姫芽&さやかバージョン！ | `wm-20251009` | 20 s (11:49–11:59, 32:19–32:29) |
| 2023-10-30 | 103期10月度Fes×LIVE 第2部 | `fes-20231030-2` | 69 s (19:24–20:33) |
| 2023-10-30 | 103期10月度Fes×LIVE 第1部 | `fes-20231030` | 160 s (14:16–14:56, 55:56–57:56) |

## No stream video (1)

| Date | Type | Title | Members | Video URL |
| --- | --- | --- | --- | --- |
| 2025-09-24 | With×MEETS | 安養寺姫芽生誕祭 ~17歳編~ | Izumi, Ginko, Kosuzu, Hime, Rurino | `/archive/hls/20250924/index.m3u8` |

**Wrong labels in the browser:** `live_index.json` marks 27 archives `video: false`, but only the 1 above actually lacks a video. The other 26 are in the bucket under the nested `archive/hls/<uuid>/<timestamp>/hls/` layout, which `bucket_videos()` in `scripts/build_live_index.py` doesn't list (it only matches `archive/hls/*/mux-v-*.m3u8`), so the browser shows them as "Not available" instead of "Video only".

## No thumbnail (2)

Not in the MEGA thumbnail archives, and the asset server no longer serves them. The browser shows a stand-in for each: a frame of the archive video at 960×540 with the date drawn in where the official cards have it (`scripts/withmeets_frame_thumbnail.py`), saved under the official thumbnail's name. If an original turns up, delete the stand-in (locally and in the bucket) and re-run `build_live_index.py`, or run it with `--force`, which re-encodes every thumbnail it has a source for and keeps the stand-ins only where it has none.

| Date | Type | Title | Stand-in frame |
| --- | --- | --- | --- |
| 2026-01-29 | With×MEETS | 村野さやかのラジオ 最終回 | `wm-20260129` at 360 s |
| 2026-03-12 | With×MEETS | スリーズブーケについて話したい！ | `wm-20260312` at 200 s |
