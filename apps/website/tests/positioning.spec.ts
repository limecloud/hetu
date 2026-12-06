import {test,expect} from '@playwright/test';

for (const locale of ['zh-CN', 'en'] as const) {
  for (const width of [375, 1440]) {
    test(`${locale} ${width}px 首页短剧案例可继续读到跨集修改与镜头复用`, async ({ page }) => {
      const prefix = locale === 'en' ? '/en' : '';
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${prefix}/`);

      const example = page.locator('#story-change');
      await expect(example.getByRole('heading', { level: 2 })).toBeVisible();
      await expect(example).toContainText(locale === 'en' ? 'Fog Harbor' : '《雾港》');
      await expect(example.locator('dt')).toHaveText(locale === 'en'
        ? ['Episode 4', 'Episode 5', 'Episode 6']
        : ['第 4 集', '第 5 集', '第 6 集']);
      expect(await example.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);

      await example.getByRole('link').click();
      await expect(page).toHaveURL(`${prefix}/blog/preview-before-production/`);
      await expect(page.locator('main')).toContainText(locale === 'en' ? 'four-second reaction shot' : '四秒反应镜头');
      const screenings = page.locator('.case-screenings');
      const players = screenings.locator('video');
      await expect(players).toHaveCount(2);
      for (const [index, duration] of [21, 19].entries()) {
        const player = players.nth(index);
        await expect(player).toHaveAttribute('preload', 'none');
        await expect(player.locator('track[default]')).toHaveAttribute('srclang', locale);
        await expect(player.locator('track')).toHaveCount(2);
        const initial = await player.evaluate(async (video: HTMLVideoElement) => {
          video.muted = true;
          await video.play();
          video.pause();
          return {duration: video.duration, width: video.videoWidth, height: video.videoHeight};
        });
        expect(initial.duration).toBeCloseTo(duration, 1);
        expect(initial).toMatchObject({width: 720, height: 404});
        await expect.poll(() => player.locator('track[default]').evaluate((element: HTMLTrackElement) =>
          Array.from(element.track.cues ?? [], cue => cue.startTime))).toEqual([0, 1, 7.3, duration - 8.75, duration - 4]);
      }
      const [first, second] = await Promise.all([players.nth(0).boundingBox(), players.nth(1).boundingBox()]);
      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      if (width === 375) expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height);
      else expect(second!.y).toBeCloseTo(first!.y, 0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const approvalGuide = page.getByRole('link', { name: locale === 'en'
        ? 'Approve and revisit a preview in Hetu'
        : '在河图认可并回看预演' });
      await expect(approvalGuide.locator('..')).toContainText(locale === 'en'
        ? 'from 0:03 to 0:07 in the episode 5 preview and from 0:08 to 0:12 in the combined cut'
        : '第 5 集预演的第 3–7 秒，在上方的合并看片版中对应第 8–12 秒');
      await approvalGuide.click();
      await expect(page).toHaveURL(`${prefix}/docs/video/`);
      await expect(page.getByRole('heading', { name: locale === 'en'
        ? 'Approve and revisit a preview'
        : '认可并回看某个预演版本' })).toBeVisible();
      await expect(page.getByRole('heading', { name: locale === 'en'
        ? 'Try your existing footage before planning new shots'
        : '试剪已有镜头，再决定补拍什么' })).toBeVisible();
      await page.goBack();
      await page.getByRole('link', { name: locale === 'en'
        ? 'Hand off a change that spans episodes'
        : '跨集修改怎么交给 Agent' }).click();
      await expect(page).toHaveURL(`${prefix}/docs/screenplays/`);
      await expect(page.getByRole('heading', { name: locale === 'en'
        ? 'Compare a change that spans episodes'
        : '关键情节跨集时，先比较改动' })).toBeVisible();
    });
  }
}

for(const prefix of ['', '/en'])for(const width of [375,1440]){
  test(`${prefix||'zh-CN'} ${width}px 从适用判断进入真实例子和指南`,async({page})=>{
    await page.setViewportSize({width,height:960});await page.goto(prefix+'/');
    const hero=page.locator('.hero-actions');await hero.locator('a').first().click();
    await expect(page.locator('#review-experience')).toBeInViewport();
    await page.goto(prefix+'/');await hero.locator('a').nth(1).click();
    await expect(page.locator('#when-to-use')).toBeInViewport();
    await expect(page.locator('#when-to-use dl > div')).toHaveCount(3);
    await page.locator('#when-to-use > a').click();await expect(page).toHaveURL(prefix+'/docs/when-to-use/');
    await expect(page.getByRole('heading',{name:prefix?'Reading can be a complete task':'只读也是完整任务',exact:true}).first()).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.goto(prefix+'/blog/intentional-differences/');await expect(page.locator('main')).toContainText(prefix?'The witness may lie':'目击者可能说谎');
    await page.screenshot({path:`test-results/positioning-${prefix?'en':'zh'}-${width}.png`,fullPage:true});
  });
}
