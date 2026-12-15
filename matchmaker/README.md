# Matchmaker

A personal Android app for reviewing match suggestions from the
**All Profiles Master List** Google Sheet.

Each card shows one suggested pair: for each person you see their name, one photo
from their collage (cropped around the face), their source, and a button that opens
their Drive profile.

- Swipe right or tap **Yes** to save a pair.
- Swipe left or tap **No** and the pair is never suggested again.
- Swipe up or tap **Shared** once you've sent the pair to both families.

## Part 1 — Google Sheet (one time)

1. Open the sheet → **Extensions → Apps Script**.
2. Delete what is in `Code.gs`, paste in the contents of
   [`apps-script/Code.gs`](apps-script/Code.gs), and click **Save**.
3. Pick **setup** in the function list at the top and click **Run**.
   Google asks for permission: choose your account → **Advanced** →
   **Go to … (unsafe)** → **Allow**. (Google shows this warning for every
   script it hasn't reviewed. This script only runs in your own account.)
   - Setup keeps a hidden backup of your current *Match Suggestions* and
     *Mutual Top Picks* sheets.
   - It adds a **Decisions** sheet where every Yes / No / Shared is recorded.
   - It turns on automatic updates. When the master list changes, the suggestions
     rebuild within 5 minutes, or straight away when you refresh the app.
4. Click **Deploy → New deployment**. Click the gear icon, choose **Web app**, then set:
   - *Execute as*: **Me**
   - *Who has access*: **Anyone**
   
   Click **Deploy** and copy the **Web app URL** (it ends in `/exec`).

A **Matchmaker** menu also appears in the sheet. Use it to rebuild the suggestions by hand.

## Part 2 — Phone

1. On your Android phone, open the repository's **Releases** page and download
   the newest `Matchmaker.apk`. If Android asks, allow your browser to install apps.
2. Open Matchmaker and paste the Web app URL from Part 1.

New versions build automatically whenever this folder changes. Install them over
the old app: your settings and decisions are kept.

## How matches are chosen

A man and a woman are only paired when:

- he is the same age or up to 10 years older;
- he is taller (when both heights are known);
- each person's stated wishes in *Requirements* are met (age range, birth years,
  minimum height, never-married).

Pairs then score higher for a 2–5 year age gap, a 3–8 inch height gap, living in the
same city, the same hometown, similar education, the same field of work, and meeting
each other's location wish (abroad, a country, Dhaka, Bangladesh). Each person gets
their top 3. When you say No to a pair, the next best person moves up.
