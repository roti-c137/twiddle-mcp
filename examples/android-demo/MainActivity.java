package dev.mobileverify.demo;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Mirror of the SwiftUI demo: a ticking clock (volatility bait), a button
 * that loads async content after 2s, a spinner, and a status label.
 * View ids are set via setContentDescription-independent resource-less ids,
 * so uiautomator sees them through content-desc instead of resource-id.
 */
public class MainActivity extends Activity {
    private final Handler handler = new Handler();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);

        TextView clock = new TextView(this);
        clock.setContentDescription("clock");
        root.addView(clock);

        Button load = new Button(this);
        load.setText("Load Data");
        load.setContentDescription("loadButton");
        root.addView(load);

        ProgressBar spinner = new ProgressBar(this);
        spinner.setContentDescription("spinner");
        spinner.setVisibility(View.GONE);
        root.addView(spinner);

        TextView status = new TextView(this);
        status.setText("Ready");
        status.setContentDescription("statusLabel");
        root.addView(status);

        setContentView(root);

        Runnable tick = new Runnable() {
            @Override
            public void run() {
                clock.setText(new SimpleDateFormat("h:mm:ss a", Locale.US).format(new Date()));
                handler.postDelayed(this, 1000);
            }
        };
        tick.run();

        load.setOnClickListener(v -> {
            load.setEnabled(false);
            spinner.setVisibility(View.VISIBLE);
            status.setText("Loading…");
            Log.i("MobileVerifyDemo", "status=Loading");
            handler.postDelayed(() -> {
                spinner.setVisibility(View.GONE);
                status.setText("Welcome back, Tyler");
                Log.i("MobileVerifyDemo", "status=Welcome back, Tyler");
                load.setEnabled(true);
            }, 2000);
        });
    }
}
