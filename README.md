<div align="center">

# 🗂️ CDMS CD Filler

**কেস ডায়েরীর খসড়া পেস্ট করুন, CDMS-এ এন্ট্রি বসে যাবে — সম্পূর্ণ অফলাইনে।**
*A fully offline Chrome extension that fills Case Diary entries into CDMS from a pasted draft.*

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/azizrahaman/cdms-cd-filler)](https://github.com/azizrahaman/cdms-cd-filler/releases)
[![Offline](https://img.shields.io/badge/100%25-offline-blue)](#-privacy--safety)
[![Chrome extension](https://img.shields.io/badge/Chrome-extension-4285F4)](#-install)

### ⬇️ [Download the extension zip](https://github.com/azizrahaman/cdms-cd-filler/releases/latest)

</div>

---

## 🎯 Why it exists

Investigating officers draft Case Diaries in Word, then retype every entry into CDMS by hand — slow, and easy to mistype. CD Filler takes the finished draft, parses it, and fills each entry into the CDMS form, saving one by one with verification.

> The officer stays in control: the extension **never** clicks Confirm CD, Send to Court, or Delete. Those final actions are always human.

## ✨ Features

| | |
|---|---|
| 📋 **Paste a whole CD draft** | Table format in, entries filled and saved one by one |
| 🔢 **Bengali digits & dates** | Converts Bengali numerals and DD-MON-RR dates automatically |
| 🧹 **Clean formatting** | Remove Format + Justify applied to every entry |
| ✅ **Per-entry verification** | Each save is checked; duplicates are guarded |
| 🚫 **Never finalises** | By code, it cannot click Confirm / Send to Court / Delete |
| 👤 **161 helper** | Assists with person entry and witness statement forms |
| 🔄 **Word converter** | Built-in tab converts Word drafts into Filler format |
| ⏰ **Keep-alive** | Optional gentle refresh so a CDMS session does not idle out mid-work |
| 🔒 **Fully offline** | No server, no analytics, no network calls of its own |

## 🚀 Install

1. Download the zip from [Releases](https://github.com/azizrahaman/cdms-cd-filler/releases/latest) and unzip it.
2. Open `chrome://extensions`, turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension` folder.
4. Open CDMS — the Filler panel appears on CD entry pages.

## 🔒 Privacy & safety

Everything runs locally in your browser. The extension only acts on `cdms.police.gov.bd` pages you open, fills only what you paste, and leaves Confirm/Send decisions to you.

## 🇧🇩 বাংলা

CDMS CD Filler একটি সম্পূর্ণ অফলাইন Chrome extension। Word-এ তৈরি কেস ডায়েরীর খসড়া পেস্ট করলেই এটি প্রতিটি এন্ট্রি CDMS-এর ফর্মে বসিয়ে সেভ করে দেয়, যাচাইসহ। Confirm CD বা Send to Court কখনোই নিজে চাপে না — চূড়ান্ত সিদ্ধান্ত সবসময় তদন্তকারী কর্মকর্তার। কোনো ডেটা বাইরে যায় না।

## 📜 License

MIT — see [LICENSE](LICENSE).

<div align="center">

*Built in Dhaka, by an investigating officer, for investigating officers.*

</div>
