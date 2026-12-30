Crowd Sense
A Hyderabad bus journey planner and operator dashboard for the TGSRTC network. Passengers can compare how soon they will arrive, where to board and how crowded each bus may be. Operators can review estimated demand, busiest stops and recent planner requests.

Open the passenger app · Operator sign-in · API health · API documentation

Independent academic prototype. Crowd estimates use a model trained on synthetic passenger counts. The timetable and route geometry come from GTFS. The demo has no verified TGSRTC live passenger feed.
Try a journey
1. Open the passenger app and search from Secunderabad to Mehdipatnam.
2. Compare all departure stands or choose one that you can reach. Check the boarding location, first wait, walking distance and arrival time.
3. Compare At boarding with Trip peak. A bus can have room at your stop and fill up later. Smart Insights compares the returned options using the selected stand filter.
4. In Stops & Live, search for Durgam Cheruvu. Nearby stops such as Cable Bridge can appear when the area name differs from the stop name.
The planner can show scheduled stops alone when a reliable road path is unavailable. A dashed road estimate is an approximation. A bus can follow a different path on the return trip.
Applications
Component	Responsibilities	Production host
[Passenger](frontend/)	Direct and transfer journeys, boarding stands, stop search, maps, trip timeline, Smart Insights and six feedback categories	Vercel
[Operator](operator/)	Key-protected analytics, demand charts, busiest stops, crowd heatmap and planner checks	Vercel
[API](crowd-sense/backend/app/)	FastAPI request validation, GTFS routing, crowd predictions, feedback and operator access	Railway
[Transit data](crowd-sense/backend/data/)	SQLite timetable and GTFS source files	Railway volume mounted at /data for writable runtime data
The two React apps call /api on their respective hosts. Local Vite proxies forward requests to FastAPI on port 8000. The production deployments use separate API gateways. A Git push alone does not redeploy these manually uploaded builds.
How predictions work
The backend uses 11 inputs covering time, weekday, peak periods, stop activity and progress along the scheduled trip. It estimates the number of passengers and converts that count to occupancy using a reference capacity of 60. Vehicle capacities can vary. Two routes with identical inputs can legitimately receive the same prediction.

The [model evaluation](crowd-sense/backend/ml/model_metrics.json) used 36,000 synthetic training samples and 9,000 synthetic test samples.
Model	MAE in passengers	RMSE	R²	Crowd class accuracy
Random Forest	3.376	4.200	0.6674	95.71%
XGBoost, selected	3.330	4.132	0.6781	95.57%
An MAE of 3.33 means the average absolute difference was 3.33 passengers on that test set. Individual errors can be larger. Real-world accuracy still needs validation against observed counts.
Run locally on Windows
Install Git with Git LFS, Python and Node.js with npm. Local development has used Python 3.14 and Node.js 22.12 or newer. Use the same account for all three terminals.
1. Get the project
git lfs install
git clone https://github.com/Pranav6352/crowd-sense.git
Set-Location .\crowd-sense
git lfs pull
While PR #1 is open, switch to phase1/model-inference-fix after cloning for the split apps. Run git lfs pull on the checked-out branch. The file crowd-sense/backend/data/hyderabad_transit.db must contain the SQLite database. A short Git LFS pointer cannot serve the timetable.
2. Start FastAPI
Open PowerShell at the repository root. The backend is inside the second crowd-sense folder.
python -m venv .venv
.\.venv\Scripts\Activate.ps1
Set-Location .\crowd-sense\backend
python -m pip install -r requirements-dev.txt
python -m uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
Check local health and interactive API docs. For ML inference, look for model_loaded set to true and prediction_mode set to ml. If the model cannot be validated, the app can fall back to heuristic estimates.
3. Start the passenger app
From the repository root in a second terminal, run the following and open localhost:5173.
Set-Location .\frontend
npm install
npm run dev -- --port 5173
4. Start the operator dashboard
From the repository root in a third terminal, generate a local operator key if one does not exist. The command preserves an existing key and copies it to the clipboard for sign-in. Keep the key private. Local credentials apply only to your own backend.
$keyFile = Join-Path $HOME ".crowd-sense\operator.key"
if (-not (Test-Path -LiteralPath $keyFile)) {
    python -c "from pathlib import Path; import secrets; p=Path.home()/'.crowd-sense'/'operator.key'; p.parent.mkdir(exist_ok=True); p.open('x', encoding='ascii').write(secrets.token_urlsafe(32))"
}
(Get-Content -LiteralPath $keyFile -Raw).Trim() | Set-Clipboard
Set-Location .\operator
npm install
npm run dev
Open localhost:5174, paste the key into the sign-in form and clear the clipboard afterwards.
5. Run the tests
From the repository root with the Python environment activated, run the backend and passenger tests.
Push-Location .\crowd-sense\backend
python -m pytest -q --basetemp "$env:TEMP\crowd-sense-$([guid]::NewGuid())"
Pop-Location
Push-Location .\frontend
node --test
Pop-Location
Tests cover boarding, route direction and geometry, journey ranking, inference, feedback, planner reliability, Smart Insights and monitoring. The unique pytest directory helps avoid Windows cleanup conflicts.
API reference
Method	Path	Use
GET	/api/health	Model readiness and evaluation metrics
GET	/api/journey/places?q=Malkajgiri	Find stops and nearby matches
GET	/api/journey/stands	Resolve individual boarding stands
GET	/api/journey/arrivals	List incoming buses
POST	/api/journey/plan	Rank routes, transfers and occupancy estimates
POST	/api/journey/insights	Answer a fixed question about the current journey
POST	/api/feedback	Store a passenger crowd report
POST	/api/telemetry/live	Receive optional location reports
GET	/api/analytics/heatmap, /api/analytics/hourly-demand, /api/analytics/busiest-stops	Operator analytics
GET	/api/analytics/planner-checks, /api/ops/status	Operator diagnostics
Configuration and limitations
- Smart Insights works with local rules. Optional OpenAI tool calling uses server-side CROWD_SENSE_INSIGHTS_LLM=1, OPENAI_API_KEY and OPENAI_MODEL. The server calculates journey facts. Invalid or unavailable provider responses fall back to route data. External API calls can incur charges.
- Road paths use available GTFS geometry. To estimate missing sections in a production planner build, configure VITE_OSRM_BASE_URL for a suitable routing service. The map can fall back to stops only.
- Model compatibility depends on the feature order and saved artifact. The [migration tool](crowd-sense/backend/ml/migrate_legacy_model.py) checks prediction parity when converting a trusted legacy model to native XGBoost format. Verify the serving schema before retraining or replacing the model.
- Privacy requires keeping environment files, keys, personal GPS history, feedback records and runtime databases outside source commits. Keep the original Git LFS timetable separate from any database that has received user reports.
Author
K. Pranav Kumar · B.Tech Computer Science and Engineering