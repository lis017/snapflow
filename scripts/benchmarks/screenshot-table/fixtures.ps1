param([string]$Out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$Out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$cases = @(
    @{ id='calendar'; headers=@('캠페인','방문일','리뷰 마감','상태'); rows=@(
        @('도란 식탁','12/08','12/18','예정'), @('호수 공방','12/18','12/28','완료'),
        @('하늘 상점','12/19','12/29','보류'), @('도란 식탁','12/28','01/08','예정')) },
    @{ id='receipt'; headers=@('주문번호','지급액','수수료','메모'); rows=@(
        @('00581','₩18,800','-₩1,080','포장 | 현장'), @('00518','₩18,080','-₩1,800',''),
        @('00851','₩0','₩0','—'), @('00815','₩108,000','-₩10,800','재확인')) },
    @{ id='compact'; headers=@('브랜드','접수','발표','공개'); rows=@(
        @('모래','03.06','03.08','03.16'), @('모래','03.08','03.09','03.18'),
        @('모아','03.09','03.10',''), @('보래','03.18','03.19','03.28'),
        @('보아','03.19','03.20','03.29'), @('보아','03.20','03.28','04.01')) },
    @{ id='compact-payout'; headers=@('정산 번호','예약일','최종액','쿠폰'); rows=@(
        @('000187','08.06','₩18,009','-₩900'), @('000781','08.08','₩18,090','-₩990'),
        @('001078','08.09','₩19,080','-₩909'), @('001708','08.16','₩18,900','-₩909'),
        @('001780','08.18','₩10,890','-₩990'), @('001807','08.19','₩10,809','-₩900')) },
    @{ id='compact-visit'; headers=@('점포','예약','방문','후기'); rows=@(
        @('연남로점','11.06','11.08','11.28'), @('연남역점','11.08','11.09','11.29'),
        @('연남동점','11.09','11.18','11.30'), @('연무로점','11.18','11.19','12.01'),
        @('연무역점','11.19','11.28',''), @('연무동점','11.28','11.29','12.09')) },
    @{ id='clipped'; headers=@('이름','방문','마감','분류'); rows=@(
        @('여울 마켓','06/08','06/18','신규'), @('여은 마켓','06/18','06/28','재방문'),
        @('새봄 서점','','06/29','신규'), @('새별 서점','06/28',$null,'대기')) }
)
foreach ($case in $cases) {
    $compact = $case.id -like 'compact*'
    $widths = if ($compact) { @(78,62,62,62) } else { @(126,94,94,126) }
    $height = if ($compact) { 22 } else { 31 }
    $width = 20 + ($widths | Measure-Object -Sum).Sum
    $bitmap = [Drawing.Bitmap]::new([int]$width, [int](20 + $height * ($case.rows.Count + 1)), [Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [Drawing.Graphics]::FromImage($bitmap)
    $font = [Drawing.Font]::new('Malgun Gothic',$(if ($compact) { 8 } else { 10 }))
    $ink = [Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(31,41,55))
    $g.Clear([Drawing.Color]::White)
    $g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    for ($row = 0; $row -le $case.rows.Count; $row++) {
        $cells = if ($row -eq 0) { $case.headers } else { $case.rows[$row - 1] }
        $x = 10
        $y = 10 + $row * $height
        $fill = if ($row -eq 0) { [Drawing.Brushes]::LightSteelBlue } elseif ($row % 2 -eq 0) { [Drawing.Brushes]::AliceBlue } else { [Drawing.Brushes]::WhiteSmoke }
        for ($col = 0; $col -lt $widths.Count; $col++) {
            $g.FillRectangle($fill,$x,$y,$widths[$col]-1,$height-1)
            if ($null -eq $cells[$col]) {
                $g.FillRectangle([Drawing.Brushes]::DarkGray,$x+2,$y+2,$widths[$col]-5,$height-5)
            } else {
                $g.DrawString($cells[$col],$font,$ink,[single]($x+7),[single]($y+4))
            }
            $x += $widths[$col]
        }
    }
    if ($case.id -like 'compact-*') {
        $scaled = [Drawing.Bitmap]::new($bitmap,[int]($bitmap.Width*0.86),[int]($bitmap.Height*0.86))
        $scaled.Save((Join-Path $Out ($case.id + '.png')),[Drawing.Imaging.ImageFormat]::Png)
        $scaled.Dispose()
    } else {
        $bitmap.Save((Join-Path $Out ($case.id + '.png')),[Drawing.Imaging.ImageFormat]::Png)
    }
    $g.Dispose()
    $font.Dispose()
    $ink.Dispose()
    $bitmap.Dispose()
}
$cases | ConvertTo-Json -Depth 7 | Set-Content -Encoding utf8 (Join-Path $Out 'answer-key.json')
