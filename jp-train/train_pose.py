import os
from ultralytics import YOLO

def main():
    model = YOLO("yolo11n-pose.pt")
    results = model.train(
        data=os.path.join(os.path.dirname(os.path.abspath(__file__)), "dataset/data.yaml"),
        epochs=120,
        imgsz=640,
        batch=16,
        device="mps",
        project=os.path.join(os.path.dirname(os.path.abspath(__file__)), "runs"),
        name="jp_aircraft_pose",
        exist_ok=True,
        patience=30,
        mosaic=0.0,
        mixup=0.0,
        degrees=6.0,
        translate=0.12,
        scale=0.25,
        fliplr=0.5,
        hsv_h=0.015,
        hsv_s=0.4,
        hsv_v=0.4,
        pose=16.0,
        verbose=True,
    )
    print("TRAIN_DONE:", results.save_dir)

if __name__ == "__main__":
    main()
