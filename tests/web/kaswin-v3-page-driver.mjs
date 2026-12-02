/** Tester-only v3 page driver. Importing creates no browser, connection or wallet.
 * The caller owns the page and the independently verified submission barrier.
 * See kaswin-v3-page-driver.md for the mandatory callback contract. */

const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const need = (condition, code) => { if (!condition) throw new Error(code); };
const decimal = value => typeof value === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value);
const integer = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);

export function createV3PageDriver({page, barrier, accept, review, timeout = 15000}) {
  need(page && typeof page.locator === 'function', 'PAGE_REQUIRED');
  need(barrier && typeof barrier.arm === 'function' && typeof barrier.beforeConfirm === 'function', 'VERIFIED_BARRIER_REQUIRED');
  need(typeof accept === 'function' && typeof review === 'function', 'VERIFIERS_REQUIRED');
  need(Number.isSafeInteger(timeout) && timeout > 0, 'TIMEOUT');
  let busy = false, blocked = false;

  async function clickOne(selector) {
    const loc = page.locator(selector);
    need(await loc.count() === 1, `EXPECTED_ONE: ${selector}`);
    await loc.click({timeout});
  }
  async function fill(selector, value) {
    const loc = page.locator(selector);
    need(await loc.count() === 1, `EXPECTED_ONE: ${selector}`);
    await loc.fill(value, {timeout});
  }
  async function expand(selector) {
    const loc = page.locator(selector);
    need(await loc.count() === 1, `EXPECTED_ONE: ${selector}`);
    if (!(await loc.evaluate(el => el.open))) await loc.locator('summary').click({timeout});
  }
  async function send(action, details, prepare) {
    need(!busy && !blocked, 'DRIVER_BUSY_OR_UNKNOWN');
    busy = true;
    let armed = false;
    try {
      // Arm before even opening a transaction flow: the page may have background activity.
      const token = await barrier.arm({page, action, details});
      need(token != null, 'BARRIER_NOT_ARMED');
      armed = true;
      // Any failure from here leaves this instance blocked, even before the click.
      blocked = true;
      await prepare();
      const modal = page.locator('#modal[open]');
      await modal.locator('[data-act="send"]').waitFor({state: 'visible', timeout});
      const text = await modal.innerText({timeout});
      need(await review({action, details, text, token}) === true, 'REVIEW_REJECTED');
      need(await barrier.beforeConfirm({page, action, details, token}) === true, 'BARRIER_NOT_READY');
      await clickOne('#modal[open] [data-act="send"]');
      // The callback obtains the actual submitted transaction from the barrier, not the DOM.
      const evidence = await accept({action, details, token});
      need(evidence?.accepted === true && hash(evidence.txid), 'ACCEPTANCE_REQUIRED');
      blocked = false;
      return evidence;
    } finally {
      // An arm failure may itself have installed a barrier or observed a submission.
      if (!armed) blocked = true;
      busy = false;
    }
  }
  async function openCreate() {
    await clickOne('#menuBtn');
    await clickOne('#menuDrawer [data-go="create"]');
    await page.locator('.create-shell').waitFor({state: 'visible', timeout});
  }
  async function create({price, minutes, execReward} = {}) {
    need(decimal(price) && integer(minutes) && (execReward === undefined || decimal(execReward)), 'CREATE_ARGUMENTS');
    return send('CREATE_ROUND', {price, minutes, execReward}, async () => {
      await openCreate();
      await fill('#cPrice', price);
      await clickOne('[data-dur="custom"]');
      await clickOne('[data-durunit="m"]');
      await fill('#cCustom', minutes);
      if (execReward !== undefined) {
        await expand('.create-shell details[data-dkey="create-adv"]');
        await fill('#cExecReward', execReward);
      }
      await clickOne('[data-act="create"]');
    });
  }
  async function buy({quantity, shard} = {}) {
    need(integer(quantity) && (shard === 'new' || hash(shard)), 'BUY_ARGUMENTS');
    return send('BUY', {quantity, shard}, async () => {
      await expand('details[data-dkey="buy-adv"]');
      const select = page.locator('#buyShardSelect');
      need(await select.count() === 1, 'SHARD_SELECT_REQUIRED');
      const chosen = await select.selectOption(shard, {timeout});
      need(chosen.length === 1 && chosen[0] === shard, 'SHARD_UNAVAILABLE');
      // The page re-renders on selection; never allow a fallback to auto.
      need(await page.locator('#buyShardSelect').inputValue({timeout}) === shard, 'SHARD_CHANGED');
      await fill('#qty', quantity);
      need(await page.locator('#buyShardSelect').inputValue({timeout}) === shard, 'SHARD_CHANGED');
      await clickOne('#buySubmit[data-act="BUY"]');
    });
  }
  const action = (name, selector) => () => send(name, {}, () => clickOne(selector));
  return Object.freeze({
    create,
    buy,
    close: action('CLOSE', '[data-act="CLOSE"]'),
    emptyClose: action('EMPTY_CLOSE', '[data-act="CLOSE"]'),
    draw: action('DRAW', '[data-act="DRAW"]'),
    payoutSelf: action('PAYOUT_SELF', '.act-hero [data-proto-act="PAYOUT_SELF"]'),
    payoutExecutor: action('PAYOUT_EXECUTOR', '.act-hero [data-proto-act="PAYOUT_EXECUTOR"]'),
    refund: action('REFUND', '.act-hero [data-proto-act="CLAIM_REFUND"]'),
    async inspect() {
      need(!busy, 'DRIVER_BUSY');
      return page.evaluate(() => ({
        hash: location.hash,
        title: document.title,
        view: document.querySelector('#view')?.innerText ?? '',
        roundBadge: document.querySelector('.round-hero .badge')?.innerText ?? null,
        modalOpen: !!document.querySelector('#modal[open]'),
      }));
    },
    get blocked() { return blocked; },
  });
}
