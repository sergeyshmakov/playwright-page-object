import type { Locator } from "@playwright/test";
import {
	ListPageObject,
	ListSelector,
	PageObject,
	RootPageObject,
	RootSelector,
	Selector,
	SelectorByRole,
} from "playwright-page-object";
import { CartItemControl } from "./CartItemControl";
import { ButtonControl } from "./controls/ButtonControl";

@RootSelector("CheckoutPage")
export class CheckoutPage extends RootPageObject {
	/** PageObject approach: use PromoCode.$.fill() */
	@Selector("PromoCodeInput")
	accessor PromoCode = new PageObject();

	/** Locator approach: use PromoCodeInput.fill() directly when you can't use PageObject yet */
	@Selector("PromoCodeInput")
	accessor PromoCodeInput!: Locator;

	@SelectorByRole("button", { name: "Apply" })
	accessor ApplyPromoButton = new ButtonControl();

	@ListSelector("CartItem_")
	accessor CartItems = new ListPageObject(CartItemControl);

	/** List without custom item type — items are plain PageObject instances */
	@ListSelector("CartItem_")
	accessor CartItemsAsPlainList = new ListPageObject();

	/** Raw Playwright locator for all cart rows (no ListPageObject) */
	@ListSelector("CartItem_")
	accessor CartItemRows!: Locator;

	async applyPromoCode(code: string) {
		await this.PromoCode.$.fill(code);
		await this.ApplyPromoButton.$.click();
	}

	async expectCartEmpty() {
		await this.CartItems.waitCount(0);
	}

	async expectCartHasItemCount(n: number) {
		await this.CartItems.waitCount(n);
	}
}
