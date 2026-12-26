document.addEventListener("DOMContentLoaded", () => {
    const STORAGE_KEY = "realTimeSalary";
    const RATE_KEY = "realTimeSalary.usdRate";
    const RATE_URL = "https://open.er-api.com/v6/latest/USD";
    const RATE_MAX_AGE = 60 * 60 * 1000; // Lấy lại tỉ giá sau 1 tiếng
    const RATE_RETRY = 60 * 1000; // Lỗi mạng thì 1 phút sau thử lại
    const $ = (id) => document.getElementById(id);
    const inputs = document.querySelectorAll("#settings input, #settings select");

    // Mốc tính theo tiền kiếm được trong ngày, giá tăng dần
    const MILESTONES = [
        { price: 5000, name: "ly trà đá 🧊" },
        { price: 25000, name: "ổ bánh mì thịt 🥖" },
        { price: 30000, name: "ly trà sữa 🧋" },
        { price: 45000, name: "tô hủ tiếu 🍜" },
        { price: 88000, name: "gói 5g sim" },
        { price: 100000, name: "tiền nước sinh hoạt " },
        { price: 200000, name: "tiền điện sinh hoạt" },
        { price: 300000, name: "chầu lẩu 🍲" },
        { price: 400000, name: "thùng bia 🍻" },
        { price: 500000, name: "chuyến du lịch ngắn ngày 🏖️" },
        { price: 600000, name: "gói claude pro" },
        { price: 800000, name: "một bình xăng đầy ắp 🚗" },
        { price: 1000000, name: "gói bảng dưỡng cơ bản 🚗" },
        { price: 5400000, name: "tiền thuê nhà 1 tháng 🏠" },
    ];

    // Tỉ giá đang dùng: { vnd: số VNĐ của 1 USD, fetchedAt: thời điểm lấy }
    let usdRate = null;
    let lastRateAttempt = -Infinity;

    // Cửa sổ ghim đang mở, null nếu không có
    let widget = null;

    // ---------- Lưu cài đặt ----------

    function toDateValue(date) {
        const pad = (n) => String(n).padStart(2, "0");
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    }

    function loadSettings() {
        let saved = {};
        try {
            saved = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
        } catch {
            // Dữ liệu hỏng hoặc trình duyệt chặn lưu trữ: dùng mặc định
        }
        inputs.forEach((input) => {
            if (typeof saved[input.id] === "string") input.value = saved[input.id];
        });
        if (!$("goalStart").value) $("goalStart").value = toDateValue(new Date());
    }

    function saveSettings() {
        const data = {};
        inputs.forEach((input) => (data[input.id] = input.value));
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        } catch {
            // Không lưu được thì vẫn chạy bình thường
        }
    }

    // ---------- Tính lương ----------

    function readConfig() {
        const toSeconds = (id) => {
            const [hours, minutes] = $(id).value.split(":").map(Number);
            return hours * 3600 + minutes * 60;
        };
        // Bỏ qua ca bị để trống hoặc có giờ kết thúc trước giờ bắt đầu
        const shifts = [
            [toSeconds("morningStart"), toSeconds("morningEnd")],
            [toSeconds("afternoonStart"), toSeconds("afternoonEnd")],
        ].filter(([start, end]) => end > start);

        const days = parseInt($("numberOfDaysInput").value) || 5;
        return {
            salary: Math.max(0, parseFloat($("salaryInput").value) || 0),
            daysPerWeek: Math.min(7, Math.max(1, days)),
            shifts,
            dailySeconds: shifts.reduce((sum, [start, end]) => sum + end - start, 0),
        };
    }

    // Tuần làm việc đếm từ thứ 2
    function isWorkingDay(date, config) {
        return (date.getDay() || 7) <= config.daysPerWeek;
    }

    // Tiền kiếm được mỗi giây làm việc trong tháng chứa `date`
    function ratePerSecond(date, config) {
        const year = date.getFullYear();
        const month = date.getMonth();
        const daysInMonth = new Date(year, month + 1, 0).getDate();
        let workingDays = 0;
        for (let d = 1; d <= daysInMonth; d++) {
            if (isWorkingDay(new Date(year, month, d), config)) workingDays++;
        }
        const totalSeconds = workingDays * config.dailySeconds;
        return totalSeconds ? config.salary / totalSeconds : 0;
    }

    // Số giây đã làm trong ngày, tính tới thời điểm `now`
    function workedSecondsToday(now, config) {
        if (!isWorkingDay(now, config)) return 0;
        const current =
            now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
        return config.shifts.reduce(
            (sum, [start, end]) =>
                sum + Math.max(0, Math.min(current, end) - start),
            0
        );
    }

    // Tiền kiếm được từ đầu ngày `from` tới `now`, mỗi tháng dùng đơn giá riêng
    function earnedSince(from, now, config) {
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        if (from > today) return 0;

        let total = 0;
        let rate = null;
        const day = new Date(from.getFullYear(), from.getMonth(), from.getDate());
        while (day < today) {
            if (rate === null || day.getDate() === 1) rate = ratePerSecond(day, config);
            if (isWorkingDay(day, config)) total += config.dailySeconds * rate;
            day.setDate(day.getDate() + 1);
        }
        return total + workedSecondsToday(now, config) * ratePerSecond(now, config);
    }

    // ---------- Tỉ giá USD ----------

    function loadCachedRate() {
        try {
            const cached = JSON.parse(localStorage.getItem(RATE_KEY));
            if (cached?.vnd > 0 && cached.fetchedAt > 0) usdRate = cached;
        } catch {
            // Không có tỉ giá cũ thì chờ lấy mới
        }
    }

    // Chỉ gọi mạng khi đang ở chế độ USD và tỉ giá đã cũ
    async function refreshRate() {
        const now = Date.now();
        if (usdRate && now - usdRate.fetchedAt < RATE_MAX_AGE) return;
        if (now - lastRateAttempt < RATE_RETRY) return;
        lastRateAttempt = now;
        try {
            const response = await fetch(RATE_URL);
            const vnd = (await response.json()).rates?.VND;
            if (!(vnd > 0)) return;
            usdRate = { vnd, fetchedAt: now };
            localStorage.setItem(RATE_KEY, JSON.stringify(usdRate));
        } catch {
            // Mất mạng thì dùng tiếp tỉ giá cũ nếu có
        }
    }

    // ---------- Hiển thị ----------

    const formatMoney = (value) =>
        `${Math.floor(value + 1e-6).toLocaleString("vi-VN")} VNĐ`;

    // Trả về { hidden, text }: `hidden` cho biết có phần đầu bị làm mờ hay không
    // `visibleDigits` là số chữ số cuối được chừa lại khi làm mờ
    function displayMoney(value, visibleDigits) {
        switch ($("displayMode").value) {
            case "blur": {
                // Thêm dấu chấm trước mỗi nhóm 3 chữ số tính từ cuối
                const tail = String(Math.floor(value + 1e-6) % 10 ** visibleDigits)
                    .padStart(visibleDigits, "0")
                    .replace(/(?=(\d{3})+$)/g, ".");
                return { hidden: true, text: `${tail} VNĐ` };
            }
            case "usd":
                if (!usdRate) return { hidden: false, text: "Chưa có tỉ giá" };
                return {
                    hidden: false,
                    text: `$${(value / usdRate.vnd).toLocaleString("en-US", {
                        minimumFractionDigits: 4,
                        maximumFractionDigits: 4,
                    })}`,
                };
            case "percent": {
                const percent = parseFloat($("displayPercent").value);
                return {
                    hidden: false,
                    text: formatMoney((value * (percent > 0 ? percent : 30)) / 100),
                };
            }
            default:
                return { hidden: false, text: formatMoney(value) };
        }
    }

    function renderMoney(element, prefix, money) {
        element.textContent = prefix;
        if (money.hidden) {
            // Chữ giả, nên bỏ hiệu ứng mờ hay đếm độ dài cũng không ra số thật
            const blurred = document.createElement("span");
            blurred.className = "blurred";
            blurred.textContent = "88";
            blurred.setAttribute("aria-hidden", "true");
            element.append(blurred);
        }
        element.append(money.text);
    }

    function updateDisplayOptions() {
        const mode = $("displayMode").value;
        $("percentRow").hidden = mode !== "percent";
        $("usdRow").hidden = mode !== "usd";
        if (mode !== "usd") return;
        refreshRate();
        $("usdStatus").textContent = usdRate
            ? `1 USD = ${Math.round(usdRate.vnd).toLocaleString("vi-VN")} VNĐ.`
            : "Chưa lấy được tỉ giá, đang thử lại.";
    }

    // Đổi số giây làm việc thành "x ngày y tiếng z phút" (1 ngày = 1 ngày công)
    function formatWorkTime(seconds, dailySeconds) {
        let minutes = Math.ceil(seconds / 60);
        const minutesPerDay = Math.round(dailySeconds / 60);
        const days = Math.floor(minutes / minutesPerDay);
        minutes %= minutesPerDay;
        const parts = [];
        if (days) parts.push(`${days.toLocaleString("vi-VN")} ngày`);
        if (minutes >= 60) parts.push(`${Math.floor(minutes / 60)} tiếng`);
        if (minutes % 60) parts.push(`${minutes % 60} phút`);
        return parts.join(" ") || "0 phút";
    }

    function updateMilestone(earnedToday, rate) {
        const reached = MILESTONES.filter((m) => earnedToday >= m.price).length;
        const next = MILESTONES[reached];
        const lines = [];
        if (reached) lines.push(`Hôm nay đã cày đủ ${MILESTONES[reached - 1].name}`);
        if (next && rate) {
            const minutes = Math.ceil((next.price - earnedToday) / rate / 60);
            lines.push(`Còn ${minutes} phút làm nữa là đủ ${next.name}`);
        }
        $("milestone").textContent = lines.join("\n");
    }

    function updateGoal(now, config, rate) {
        const price = parseFloat($("goalPrice").value) || 0;
        const visible = price > 0 && rate > 0;
        $("goal").hidden = !visible;
        if (!visible) return;

        const name = $("goalName").value.trim() || "Món muốn mua";
        const startValue = $("goalStart").value || toDateValue(now);
        const earned = earnedSince(new Date(`${startValue}T00:00:00`), now, config);
        const done = earned >= price;

        $("goalTitle").textContent = `🎯 ${name}: tốn ${formatWorkTime(
            price / rate,
            config.dailySeconds
        )} làm việc`;
        $("goalProgress").value = Math.min(100, (earned / price) * 100);
        $("goalStatus").textContent = done
            ? "🎉 Đủ tiền rồi, mua thôi!"
            : `${Math.floor((earned / price) * 100)}% · còn ${formatWorkTime(
                  (price - earned) / rate,
                  config.dailySeconds
              )} làm nữa là đủ`;
    }

    function update() {
        render();
        renderWidget();
    }

    function render() {
        const now = new Date();
        const config = readConfig();
        const rate = ratePerSecond(now, config);
        updateDisplayOptions();

        if (!rate) {
            $("result").textContent = "Bấm ⚙️ để nhập lương";
            $("today").textContent = "";
            $("milestone").textContent = "";
            $("goal").hidden = true;
            document.title = "Lương theo thời gian thực";
            return;
        }

        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const month = displayMoney(earnedSince(monthStart, now, config), 6);
        const today = workedSecondsToday(now, config) * rate;

        renderMoney($("result"), "", month);
        // Tiền một ngày thường chỉ có 6 chữ số, chừa cả 6 là lộ hết nên chỉ chừa 4
        renderMoney($("today"), "Hôm nay: ", displayMoney(today, 4));
        document.title = (month.hidden ? "•••" : "") + month.text;
        updateMilestone(today, rate);
        updateGoal(now, config, rate);
    }

    // ---------- Cửa sổ ghim ----------

    function renderWidget() {
        if (!widget) return;
        widget.document.body.replaceChildren(
            document.querySelector("main").cloneNode(true)
        );
    }

    async function toggleWidget() {
        if (widget) {
            widget.close();
            return;
        }
        let opened;
        try {
            opened = await documentPictureInPicture.requestWindow({
                width: 320,
                height: 220,
            });
        } catch (error) {
            console.error("Không mở được cửa sổ ghim:", error);
            return;
        }
        widget = opened;
        const css = widget.document.createElement("link");
        css.rel = "stylesheet";
        css.href = document.querySelector('link[rel="stylesheet"]').href;
        widget.document.head.append(css);
        widget.document.body.className = "widget";
        widget.addEventListener("pagehide", () => {
            if (widget === opened) widget = null;
        });
        // Tab chính bị ẩn thì timer chạy chậm, nên dùng timer của cửa sổ ghim
        widget.setInterval(update, 1000);
        renderWidget();
    }

    // ---------- Khởi động ----------

    function toggleSettings(open) {
        $("settings").hidden = !open;
        $("settingsToggle").setAttribute("aria-expanded", String(open));
    }

    $("settingsToggle").addEventListener("click", () =>
        toggleSettings($("settings").hidden)
    );
    if ("documentPictureInPicture" in window) {
        $("pinToggle").hidden = false;
        $("pinToggle").addEventListener("click", toggleWidget);
    }
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") toggleSettings(false);
    });

    inputs.forEach((input) =>
        input.addEventListener("input", () => {
            saveSettings();
            update();
        })
    );

    loadSettings();
    loadCachedRate();
    update();
    setInterval(update, 1000);
});
