# v4 playback sinxronizasiyası

## Səbəb və düzəliş

- **İlk play itir.** `video` və `tick` eyni göndərən üzrə bir sıra həddi paylaşırdı. Daha böyük `seq`-li `tick` bir brokerdən tez gələndə başqa brokerdən gələn `play` emal olunmurdu. `tick` və açıq əmrlər indi ayrı sıralanır. `play` bütün brokerlərdə itəndə ardıcıl iki aktual host `tick`-i qonağın pleyerini yenidən sinxronlaşdıra bilir.
- **Play geri alınır.** Göndərən üzrə `seq` gecikmiş B `pause`-unu A-nın daha yeni `play` əmri ilə müqayisə edə bilmirdi. Lokal harness-də gecikmiş `pause` A-nı dayandırdı, sonra A-nın `tick`-i B-də `play`-i qabaqladı və hər iki pleyer 63.81-də dayandı. Əmrlər artıq mövcud imzalı vaxtla müqayisə olunur. Cavab göndərən iştirakçı öz saatı geri qalsa da gördüyü son əmrin vaxtını nəzərə alır. Həmin əmrdən köhnə `tick` və buffering bildirişləri keçmir.
- **Pleyer yarışları.** Əmr pleyer seçilməmiş gələndə işçi son əmri pleyer aktivləşənədək saxlayır. Uzaq əmrin doğurduğu media hadisələri ayrıca tutulur. İstifadəçinin sürətli pause/play/seek əmrləri əvvəlki 900 ms-lik ümumi susdurmaya düşmür.

## Yoxlama

Repo kökündən `node dist/check-v4.cjs`. Köhnə harness sınaqları və doqquz playback sınağı keçir. `--sync` yalnız yeni sınaqları işlədir. Harness `dist` altında ayrıca verilir. v4 paket sxemi, imza, replay pəncərəsi və seçilmiş pleyer üçün sənəd yoxlaması qüvvədədir.

İki real Chrome 158 instansiyasında və üç brokerlə `wp-live.cjs` ssenarisini təkrar et. İlk play-i 1,5 və 8,5 saniyədə, seek 60-dan sonrakı vəziyyəti, B pause-dan 3 saniyə sonra A play-i və B-nin sürətli pause/play keçidini ölç. B gec aktivləşəndə və seek zamanı media yüklənməsi uzananda da yoxla. Əmr itərsə, hər nüsxə üçün broker, göndərən, `seq`, imzalı vaxt və media hadisəsini tut. Real Chrome qaçışlarında paket izi olmadığı üçün konkret canlı nasazlıqların səbəbi hələ təsdiqlənməyib.
